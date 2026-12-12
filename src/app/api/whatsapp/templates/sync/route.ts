import { internationalPhone } from '@/lib/whatsapp/international-phone';
import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { decrypt } from '@/lib/whatsapp/encryption';
import { META_API_BASE } from '@/lib/whatsapp/meta-api';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators';
import { templateSyncChanged } from '@/lib/whatsapp/template-sync';
import { chunkIds } from '@/lib/supabase/batching';
import type { TemplateButton, TemplateSampleValues } from '@/types';

/**
 * Sync message templates from Meta → local message_templates table.
 *
 * The local catalog stores Meta's status enum verbatim (APPROVED /
 * PENDING / REJECTED / PAUSED / DISABLED / IN_APPEAL / PENDING_DELETION)
 * so the edit / resubmit / delete flows can distinguish recoverable
 * states (PAUSED) from terminal ones (DISABLED) and so webhook events
 * land 1:1 without a translation table.
 *
 * Locally-created templates (no Meta counterpart) are NOT deleted —
 * they remain visible so the user can notice drift and clean up.
 * Templates that came from Meta but are no longer there (deleted on
 * Meta) are kept and marked DELETED instead of silently lingering as
 * APPROVED.
 */

interface MetaButton {
  type: string;
  text: string;
  url?: string;
  phone_number?: string;
  example?: string[] | string;
}

interface MetaTemplateComponent {
  type: string;
  text?: string;
  format?: string;
  buttons?: MetaButton[];
  example?: {
    header_text?: string[];
    header_handle?: string[];
    body_text?: string[][];
    body_text_named_params?: { param_name: string; example: string }[];
    header_text_named_params?: { param_name: string; example: string }[];
  };
}

interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  components?: MetaTemplateComponent[];
  quality_score?: { score?: string } | string;
}

function normalizeCategory(
  meta: string
): 'Marketing' | 'Utility' | 'Authentication' {
  const upper = meta.toUpperCase();
  if (upper === 'UTILITY') return 'Utility';
  if (upper === 'AUTHENTICATION') return 'Authentication';
  return 'Marketing';
}

function normalizeQualityScore(
  raw: MetaTemplate['quality_score']
): 'GREEN' | 'YELLOW' | 'RED' | null {
  const score =
    typeof raw === 'string' ? raw : raw?.score ? String(raw.score) : null;
  if (!score) return null;
  const upper = score.toUpperCase();
  return upper === 'GREEN' || upper === 'YELLOW' || upper === 'RED'
    ? (upper as 'GREEN' | 'YELLOW' | 'RED')
    : null;
}

function parseButtons(metaButtons: MetaButton[] | undefined): TemplateButton[] {
  if (!metaButtons?.length) return [];
  const out: TemplateButton[] = [];
  for (const b of metaButtons) {
    switch (b.type?.toUpperCase()) {
      case 'QUICK_REPLY':
        out.push({ type: 'QUICK_REPLY', text: b.text });
        break;
      case 'URL':
        out.push({
          type: 'URL',
          text: b.text,
          url: b.url ?? '',
          example: Array.isArray(b.example) ? b.example[0] : b.example,
        });
        break;
      case 'PHONE_NUMBER':
        out.push({
          type: 'PHONE_NUMBER',
          text: b.text,
          phone_number: internationalPhone(b.phone_number ?? ''),
        });
        break;
      case 'COPY_CODE':
        out.push({
          type: 'COPY_CODE',
          text: b.text,
          example: Array.isArray(b.example)
            ? (b.example[0] ?? '')
            : (b.example ?? ''),
        });
        break;
      // OTP, FLOW, etc — out of scope for v1; drop silently.
    }
  }
  return out;
}

function extractSampleValues(
  body: MetaTemplateComponent | undefined,
  header: MetaTemplateComponent | undefined
): TemplateSampleValues | null {
  // Meta returns body_text as a 2D array — one row per example set.
  // We take the first row (most templates have exactly one).
  const namedSamples = (
    component: MetaTemplateComponent | undefined,
    samples: { param_name: string; example: string }[] | undefined
  ) =>
    samples?.length
      ? extractTemplateVariables(component?.text ?? '').map(
          (key) =>
            samples.find((sample) => sample.param_name === key)?.example ?? ''
        )
      : undefined;
  const bodySample =
    body?.example?.body_text?.[0] ??
    namedSamples(body, body?.example?.body_text_named_params);
  const headerSample =
    header?.example?.header_text ??
    namedSamples(header, header?.example?.header_text_named_params);
  if (!bodySample?.length && !headerSample?.length) return null;
  const sv: TemplateSampleValues = {};
  if (bodySample?.length) sv.body = bodySample;
  if (headerSample?.length) sv.header = headerSample;
  return sv;
}

export async function POST() {
  try {
    // Syncing rewrites the account-wide template catalog, which is
    // settings-class data: `canEditSettings` and the message_templates
    // insert/update RLS policies (migration 017) both require 'admin'.
    // Resolving account_id off the profile only proved membership.
    const { supabase, accountId, userId } = await requireRole('admin');

    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .single();

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            'WhatsApp not configured. Connect your WhatsApp Business account in Settings first.',
        },
        { status: 400 }
      );
    }

    if (!config.waba_id) {
      return NextResponse.json(
        {
          error:
            'WABA (WhatsApp Business Account) ID missing. Re-connect your account in Settings.',
        },
        { status: 400 }
      );
    }

    const accessToken = decrypt(config.access_token);

    const metaTemplates: MetaTemplate[] = [];
    let nextUrl: string | null =
      `${META_API_BASE}/${config.waba_id}/message_templates?limit=100&fields=id,name,language,status,category,components,quality_score`;
    const PAGE_CAP = 20;
    let pageCount = 0;
    let sawData = false;

    while (nextUrl && pageCount < PAGE_CAP) {
      pageCount++;
      const metaRes: Response = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!metaRes.ok) {
        let metaErr = `Meta API error: ${metaRes.status}`;
        try {
          const body = await metaRes.json();
          if (body?.error?.message) metaErr = body.error.message;
        } catch {
          // response wasn't JSON — keep the fallback
        }
        return NextResponse.json({ error: metaErr }, { status: 502 });
      }

      const metaBody: {
        data?: MetaTemplate[];
        paging?: { next?: string };
      } = await metaRes.json();
      if (metaBody.data) {
        sawData = true;
        metaTemplates.push(...metaBody.data);
      }
      nextUrl = metaBody.paging?.next ?? null;
    }

    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    const errors: { name: string; language: string; message: string }[] = [];

    for (const t of metaTemplates) {
      const body = (t.components ?? []).find((c) => c.type === 'BODY');
      const header = (t.components ?? []).find((c) => c.type === 'HEADER');
      const footer = (t.components ?? []).find((c) => c.type === 'FOOTER');
      const buttons = (t.components ?? []).find((c) => c.type === 'BUTTONS');

      const parsedButtons = parseButtons(buttons?.buttons);
      const sampleValues = extractSampleValues(body, header);

      const headerFormat = header?.format?.toUpperCase();
      const headerType =
        headerFormat === 'TEXT' ||
        headerFormat === 'IMAGE' ||
        headerFormat === 'VIDEO' ||
        headerFormat === 'DOCUMENT'
          ? headerFormat.toLowerCase()
          : null;

      const row = {
        // Account tenancy + user audit, same split as the submit
        // route. account_id is NOT NULL on message_templates
        // post-017, so an INSERT without it errors.
        account_id: accountId,
        user_id: userId,
        name: t.name,
        category: normalizeCategory(t.category),
        language: t.language,
        header_type: headerType,
        header_content: header?.text ?? null,
        header_handle: header?.example?.header_handle?.[0] ?? null,
        body_text: body?.text ?? '',
        footer_text: footer?.text ?? null,
        buttons: parsedButtons.length ? parsedButtons : null,
        sample_values: sampleValues,
        status: normalizeStatus(t.status),
        meta_template_id: t.id,
        quality_score: normalizeQualityScore(t.quality_score),
        updated_at: new Date().toISOString(),
      };

      const { data: existing, error: lookupErr } = await supabase
        .from('message_templates')
        .select('*')
        .eq('account_id', accountId)
        .eq('name', t.name)
        .eq('language', t.language)
        .maybeSingle();

      if (lookupErr) {
        errors.push({
          name: t.name,
          language: t.language,
          message: lookupErr.message,
        });
        continue;
      }

      if (existing?.id) {
        const sampleUrl =
          headerType === 'image' &&
          row.header_handle?.startsWith('https://') &&
          (!existing.header_media_url ||
            existing.header_media_url === existing.header_handle)
            ? row.header_handle
            : null;
        const media = sampleUrl ? { header_media_url: sampleUrl } : {};
        if (!templateSyncChanged(existing, row)) {
          // Refresh expiring sample URLs without reporting a template content edit.
          if (
            existing.header_handle !== row.header_handle ||
            (sampleUrl && sampleUrl !== existing.header_media_url)
          ) {
            const { error } = await supabase
              .from('message_templates')
              .update({ header_handle: row.header_handle, ...media })
              .eq('id', existing.id);
            if (error) {
              errors.push({
                name: t.name,
                language: t.language,
                message: error.message,
              });
              continue;
            }
          }
          unchanged++;
          continue;
        }
        const { error: updErr } = await supabase
          .from('message_templates')
          .update({ ...row, ...media })
          .eq('id', existing.id);
        if (updErr) {
          errors.push({
            name: t.name,
            language: t.language,
            message: updErr.message,
          });
        } else {
          updated++;
        }
      } else {
        const { error: insErr } = await supabase
          .from('message_templates')
          .insert({
            ...row,
            ...(headerType === 'image' &&
            row.header_handle?.startsWith('https://')
              ? { header_media_url: row.header_handle }
              : {}),
          });
        if (insErr) {
          errors.push({
            name: t.name,
            language: t.language,
            message: insErr.message,
          });
        } else {
          inserted++;
        }
      }
    }

    // Mark templates Meta no longer lists. Only trusted when we read the
    // whole catalog: a truncated or empty-bodied response would otherwise
    // flag live templates as deleted.
    const truncated = pageCount >= PAGE_CAP && nextUrl !== null;
    let deleted = 0;
    if (sawData && !truncated) {
      const metaIds = new Set(metaTemplates.map((t) => t.id));
      const { data: local } = await supabase
        .from('message_templates')
        .select('id, meta_template_id')
        .eq('account_id', accountId)
        .not('meta_template_id', 'is', null)
        .neq('status', 'DELETED');
      const goneIds = (local ?? [])
        .filter((r) => !metaIds.has(r.meta_template_id as string))
        .map((r) => r.id as string);
      for (const chunk of chunkIds(goneIds)) {
        const { error: delErr } = await supabase
          .from('message_templates')
          .update({ status: 'DELETED', updated_at: new Date().toISOString() })
          .in('id', chunk);
        if (delErr) {
          errors.push({
            name: '(deleted templates)',
            language: '',
            message: delErr.message,
          });
        } else {
          deleted += chunk.length;
        }
      }
    }

    return NextResponse.json({
      success: errors.length === 0,
      total: metaTemplates.length,
      inserted,
      updated,
      unchanged,
      deleted,
      errors,
      truncated,
    });
  } catch (error) {
    // Auth failures map to 401/403 rather than being folded into the
    // generic 500 below, which surfaces `error.message` as a sync failure.
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error syncing WhatsApp templates:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : 'Failed to sync templates',
      },
      { status: 500 }
    );
  }
}
