// ============================================================
// POST /api/broadcasts — the dashboard wizard's create: save a broadcast
// for its audience, then keep it as a draft, schedule it, or start it.
// It goes through createBroadcast, the same save as POST /api/v1/broadcasts.
//
// Body: { id, name, handoff_id?, template_id?, template_category?, template_draft?, template_name,
//         template_language, variables, audience, header_media_url?,
//         header_media_id?, scheduled_at?, draft? }
// `id` is chosen by the wizard, so a lost reply still knows the broadcast.
// With a template id it is saved as a draft with its recipients, and
// started through POST /api/broadcasts/{id}/template (Meta review).
//
// Response (200): { id, status, scheduled_at, total_recipients }
// ============================================================

import { NextResponse, after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { ContactError } from '@/lib/api/v1/contacts';
import type { AudienceConfig } from '@/lib/broadcasts/audience';
import { resolveAudienceRecipients } from '@/lib/broadcasts/audience-recipients';
import type { VariableMapping } from '@/lib/broadcasts/variables';
import { saveBroadcastTemplateDraft } from '@/lib/broadcasts/template-draft';
import type { TemplatePayload } from '@/lib/whatsapp/template-validators';
import {
  createBroadcast,
  deliverBroadcast,
  BroadcastError,
} from '@/lib/whatsapp/broadcast-core';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

// MUST equal ROUTE_MAX_DURATION_SECONDS in lib/whatsapp/broadcast-limits
// (literal required). Enforced by broadcast-limits.test.ts.
export const maxDuration = 300;

const text = (value: unknown) => (typeof value === 'string' ? value : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    const requestStartedAt = Date.now();
    const draft = body.draft === true;
    if (!draft) {
      // Same bucket as /start: this is "starting a campaign" too.
      const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast);
      if (!limit.success) return rateLimitResponse(limit);
    }

    const variables = (body.variables ?? {}) as Record<string, VariableMapping>;
    const audience = (body.audience ?? {}) as AudienceConfig;

    const templateId = text(body.template_id);
    if (templateId && body.template_draft) {
      try {
        await saveBroadcastTemplateDraft(
          supabase,
          accountId,
          userId,
          templateId,
          body.template_draft as TemplatePayload
        );
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : 'Failed to save the template' },
          { status: 400 }
        );
      }
    }

    const created = await createBroadcast(supabase, accountId, userId, {
      id: text(body.id) ?? undefined,
      name: text(body.name),
      templateName: text(body.template_name) ?? '',
      templateLanguage: text(body.template_language),
      template: templateId
        ? { id: templateId, category: text(body.template_category) ?? '' }
        : null,
      handoffId: UUID.test(text(body.handoff_id) ?? '') ? text(body.handoff_id) : null,
      // Found after the broadcast is saved, so it shows in the list at once.
      contacts: () => resolveAudienceRecipients(supabase, accountId, userId, audience, variables),
      variables,
      audienceFilter: {
        type: audience.type,
        tagIds: audience.tagIds,
        customField: audience.customField,
        excludeTagIds: audience.excludeTagIds,
      },
      headerMediaUrl: text(body.header_media_url),
      headerMediaId: text(body.header_media_id),
      scheduledAt: text(body.scheduled_at),
      draft,
    });

    // Fan out on the service-role client after the reply, like /start.
    const plan = created.plan;
    if (plan) after(() => deliverBroadcast(supabaseAdmin(), plan, { requestStartedAt }));

    return NextResponse.json({
      id: created.broadcastId,
      status: created.status,
      scheduled_at: created.scheduledAt,
      total_recipients: created.accepted,
    });
  } catch (error) {
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code, ...error.details },
        { status: error.status }
      );
    }
    if (error instanceof ContactError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error in broadcast create POST:', error);
    return toErrorResponse(error);
  }
}
