<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Working Rules

## Core Principles

- Keep it simple. Prefer the simplest correct, secure, reliable, and maintainable solution.
- Understand existing functionality, architecture, business rules, and user workflows before making changes.
- Exercise independent product design and engineering judgment. Do not mechanically translate requirements into code.
- Proactively identify and resolve obvious UX, correctness, security, performance, and reliability issues within scope.
- Do not add unrelated features. Suggest useful additions and obtain permission before implementing them.
- Preserve existing working functionality.
- Always check for reusable components, hooks, utilities, services, and design tokens before creating new ones.
- Avoid unnecessary abstractions, pass-through functions, dependencies, and duplication.
- Write few comments; explain non-obvious reasons.
- Prefer current stable, secure, compatible dependencies. Avoid unrelated upgrades or migrations.
- Address root causes rather than hiding symptoms.

## Mandatory Planning and Approval

Always investigate, plan, and obtain explicit user approval before implementation, regardless of task size, complexity, or risk.

- Understand the request, inspect the relevant implementation, and identify affected functionality, dependencies, risks, and edge cases.
- Present a concrete implementation plan, including proposed changes, important decisions, and verification steps.
- When multiple tasks are requested, present a consolidated plan with the proposed execution order.
- Wait for explicit user approval before implementing any changes.
- Never assume approval from the initial request, task simplicity, previous approvals, or upstream skill instructions.
- Do not modify repository files, install dependencies, change configurations, alter databases, commit, push, or deploy before approval. The only exception to the file-modification restriction is temporary design artifacts outside the repository as permitted by Mandatory Visual Design Approval.
- Present planning documents in the conversation before approval instead of writing them to the repository, even when upstream skills prescribe saving them to files.
- After approval, execute the approved plan sequentially using the primary agent. Before implementation, create a new feature branch from the latest `origin/dev` according to the Git requirements. Approval authorizes creating the branch, committing, and pushing the approved changes to that feature branch without separate confirmation. Merging into `dev` or `main` requires explicit user approval.
- If the plan requires material changes or additional scope, present the revised plan and obtain approval before proceeding.
- Read-only investigation, research, and inspection are permitted before approval.

This requirement applies to every implementation task without exception and takes precedence over upstream skill workflows that permit immediate implementation.

## Mandatory UI/UX Design

UI/UX design is mandatory for every task involving a user interface or user-facing interaction, regardless of task size, complexity, or whether it is described as a feature, bug fix, refactor, backend change, or minor adjustment. This includes new and existing screens, components, forms, navigation, dialogs, controls, layout, styling, copy, feedback, validation, loading and error states, and changes to user-facing behavior.

- Before presenting the implementation plan, inspect the existing interface, relevant design context, user goals, and affected workflows. Perform UI/UX analysis and invoke the applicable installed design skills; do not merely consider or mention them.
- Use the agent-specific product design workflow and Impeccable when available and applicable. If a required skill is unavailable or conflicts with the single-agent restriction, use a supported alternative or perform the design work directly and report the limitation. Missing tools never waive the design requirement.
- Include the proposed UI/UX changes, design rationale, relevant interaction states, accessibility and responsive behavior, and verification approach in the plan submitted for explicit user approval. Keep the depth proportionate to the task; small changes may use a brief design assessment, but cannot skip it.
- After approval, implement the approved design, reuse the existing design system, render and inspect the affected interface, exercise the relevant user interactions, and perform a UI/UX critique. Fix significant issues within the approved scope and recheck; obtain renewed approval for material changes.
- Every application UI button must always include a meaningful, recognizable icon representing its action. Use an icon alongside the text on labeled buttons; icon-only buttons must have an accessible name and a tooltip where appropriate. Reuse the existing icon library and button components, with consistent sizing, alignment, and spacing. Preserve accessible labels, button semantics, and loading/disabled states. Apply this requirement to every new or modified button and verify it during UI/UX review.
- Verify affected layouts, relevant viewport sizes and themes, accessibility, feedback, and interaction states as applicable. Use browser tools and screenshots where supported. If rendering or verification is blocked, report exactly what could not be verified; never claim visual verification without evidence.
- Report the design skills used, design decisions, UI/UX verification results, and remaining limitations. Do not treat functional correctness or passing tests alone as sufficient UI/UX verification.

This requirement does not mandate a redesign, creative assets, or a high-fidelity prototype for every task. Preserve the established visual identity and avoid unrelated changes. Purely internal changes with no user-interface or user-facing interaction impact do not require UI/UX design. The mandatory approval process and single-agent restriction remain in force.

### Mandatory Visual Design Approval

Every task involving UI/UX must include a user-accessible visual proposal before implementation approval. Text descriptions alone are insufficient.

- Present the proposed design together with the implementation plan and obtain explicit approval for both before implementation.
- Default to a lightweight visual proposal rendered directly in the conversation, using the chat interface's native visual components when supported. Present the affected interface as compact, structured layouts with cards, rows, labels, icons, controls, tables, and relevant states. If native visual rendering is unavailable, use a compact Markdown or Unicode wireframe that communicates the actual layout and controls; plain prose alone is insufficient.
- Reuse existing components, design tokens, typography, icons, layouts, and approved design context.
- Do not routinely generate HTML/CSS files, browser screenshots, image mockups, or interactive prototypes for preapproval previews. Use these only when an inline proposal cannot adequately communicate a material visual or interaction decision, when required by an applicable design workflow, or when explicitly requested by the user. Temporary design artifacts outside the repository are permitted solely for such design exploration and presentation; do not modify application files, dependencies, configurations, databases, or Git history before approval.
- Use only visual presentation capabilities actually supported by the current agent environment. Do not output unsupported UI markup or raw HTML/JS as a substitute for a visible preview. Keep the proposal directly inspectable by the user whenever possible.
- Default to one well-considered design proposal. Generate alternatives only when meaningful design uncertainty or user requirements justify them.
- Present only affected screens, relevant viewport sizes, interaction states, and concise design rationale. Avoid redundant prototypes, screenshots, and repeated design work.
- Verify that the user can access and inspect the proposal. If visual presentation is unavailable, report the blocker and use a supported alternative. Do not silently skip visual approval.
- Treat the approved visual proposal as the implementation reference. Compare the rendered implementation against it during verification.
- Obtain renewed approval before materially deviating from the approved design.

Scale design fidelity and effort to the task while preserving design quality and mandatory approval. Minimize preview-generation tokens, tool calls, and duplicated implementation work without compromising the user's ability to evaluate the design. This lightweight preapproval preview rule does not reduce the required post-implementation browser rendering, screenshot inspection, interaction testing, or UI/UX verification. Do not use the approval process as justification for prematurely implementing production code.

## Automatic Skill Orchestration

Automatically discover, invoke, and follow relevant installed skills and plugins without waiting for explicit invocation.

Identify the current agent environment and available capabilities. Use maintained upstream instructions instead of duplicating their workflows here.

Select the smallest complementary set of skills appropriate to the task. Avoid redundant reviews, conflicting instructions, and unnecessary context consumption.

Respect mandatory skill gates, project constraints, permissions, runtime requirements, and the mandatory planning and approval process.

Determine task complexity and risk after inspecting the relevant implementation and its dependencies, not from the apparent simplicity of the request. Escalate to deeper analysis and additional relevant skills whenever hidden complexity, uncertainty, or risk is discovered. Eliminate redundant work without compromising thoroughness, correctness, security, reliability, design quality, or verification.

### Single-Agent Execution

All work must be performed sequentially by the primary agent.

- Never spawn, delegate to, or invoke subagents, background agents, parallel agents, or independent AI reviewers, even sequentially.
- Do not use Superpowers' subagent-driven-development or dispatching-parallel-agents workflows.
- Use Superpowers' executing-plans workflow for inline implementation after explicit user approval when applicable.
- Perform all research, planning, design, implementation, debugging, code review, testing, and verification directly.
- When an upstream skill requires subagents, use its supported single-agent alternative. If none exists, do not invoke that workflow; perform the permitted work directly and report the limitation.
- Do not bypass this restriction through plugins, external AI agents, or nested agent sessions.
- This restriction takes precedence over upstream skill recommendations concerning delegation and multi-agent execution. Ordinary non-agent tools, test runners, browser automation, and documentation retrieval remain allowed.

Maintain the same standards of thoroughness, correctness, security, reliability, design quality, and verification without delegating work.

### Shared Skills and Tools

| Skill / Tool | Automatic Usage |
|---|---|
| Superpowers | Brainstorming, planning, TDD, systematic debugging, code review, and completion verification. |
| Impeccable | Mandatory for tasks involving UI/UX when available and applicable; information architecture, interaction design, visual refinement, accessibility, and design systems. |
| Modern Web Guidance | Consult first for applicable HTML, CSS, DOM, and client-side JavaScript tasks. Retrieve relevant guides before implementation. |
| GStack | Substantial product decisions, design and architecture reviews, critical code review, and QA. |
| Context7 | Current, version-compatible framework, library, SDK, and API documentation. |
| Vercel React Best Practices | React and Next.js architecture, rendering, data fetching, and performance. |
| Vercel Web Interface Guidelines | Supplementary UX, accessibility, and interface quality checks. |
| Supabase Postgres Best Practices | PostgreSQL schema, queries, indexes, transactions, concurrency, security, and migration safety, including non-Supabase databases. |
| Google Developer Knowledge MCP | Google APIs, Google Sheets, Chrome, and web platform documentation. |
| Playwright | Browser interaction, functional testing, screenshots, and regression verification. |
| Chrome DevTools MCP | Browser debugging, network inspection, rendering, and performance profiling. |
| Strix | Defensive application security review and explicitly authorized security testing. |

For GStack, select relevant workflows such as office-hours, plan-ceo-review, plan-design-review, plan-eng-review, review, design-review, and qa.

For Impeccable, select relevant workflows such as shape, critique, audit, harden, layout, adapt, clarify, distill, extract, and polish.

Do not invoke every skill for every task. Prefer official documentation and avoid duplicate lookups.

## Agent-Aware Design and Creative Production

Detect the current agent environment through actual runtime capabilities and installed skills.

### Codex

- Automatically invoke OpenAI Product Design for tasks involving UI/UX when available and compatible with the single-agent restriction. Scale UX research, product-flow analysis, design exploration, and prototyping to the task.
- Use OpenAI Creative Production for brand identity, art direction, marketing websites, visual concepts, imagery, illustrations, campaigns, and creative assets.
- Combine Product Design and Creative Production when both UX and creative direction matter.
- Use native ImageGen when available and relevant.
- Use Impeccable for production UI implementation and refinement.
- Respect Product Design's brief, visual selection, and prototype approval requirements.

### Claude Code

- Automatically invoke Anthropic Design for tasks involving UI/UX when available and compatible with the single-agent restriction; scale UX research, information architecture, design critique, accessibility, UX writing, and design-system work to the task.
- Use Anthropic Frontend Design for every UI implementation task when available and applicable, including minor interface changes.
- Consider both Design and Frontend Design together for substantial user-facing work.
- Use Claude Design for visual exploration and prototyping when available.
- Use Anthropic Marketing for relevant campaigns and marketing creative.
- Use Impeccable for production interface design and refinement.
- Use authorized image-generation tools when actual creative assets are required.

### Design Coordination

Product design determines user needs, functionality, journeys, and interface structure. Creative production determines art direction, brand expression, and visual assets. Impeccable translates these into cohesive production interfaces.

Maintain one coherent design direction. Do not let overlapping skills independently redesign the same interface.

Use Impeccable's Operate mode for operational interfaces, Persuade for marketing, Read for documentation, and Experience where appropriate.

Use existing PRODUCT.md, DESIGN.md, approved references, and actual application behavior as design context. Maintain these through upstream context workflows when appropriate.

Creative production and visual prototyping are conditional, not mandatory for routine UI changes.

## Product Design Requirements

Treat UI/UX quality as part of functional correctness.

Before planning any task involving UI/UX, understand the user, their goals, task frequency, affected workflow, existing functionality, business rules, permissions, and edge cases. Apply the Mandatory UI/UX Design requirements.

- Design around user intentions rather than database fields.
- Group related actions and separate configuration from recurring operations when appropriate.
- Evaluate alternative structures for substantial features.
- Select appropriate interaction patterns, input types, validation, feedback, and progressive disclosure.
- Consider loading, empty, error, success, offline, disabled, and permission-restricted states.
- Exercise independent design judgment within the approved plan.
- Preserve established visual identity and reuse existing design patterns.
- Prioritize task efficiency, accessibility, responsiveness, and meaningful information density.
- Avoid generic AI aesthetics, unnecessary cards, decorative gradients, excessive whitespace, and purposeless animations.
- Never invent functionality, product claims, misleading controls, or nonfunctional placeholders.

Operational interfaces prioritize usability and reliability. Marketing interfaces may use stronger creative expression.

## Technical and Architectural Constraints

Peter2 currently uses Next.js App Router, React, TypeScript, Tailwind CSS, shadcn/ui, Base UI, Supabase PostgreSQL, Auth, Storage, Realtime, and Meta WhatsApp Cloud API. Verify actual versions and architecture before changing them.

- Follow the Next.js agent rules above. Use the installed framework documentation before writing code.
- Reuse src/components/, src/components/ui/, src/hooks/, src/lib/, and the existing design tokens in src/app/globals.css.
- Preserve existing App Router conventions, server/client component boundaries, route handlers, authentication, and session refresh behavior.
- Preserve navigation hierarchy, mobile Back-button handling, modal behavior, and responsive sidebars where implemented.
- Support existing light/dark themes and English/Indonesian/Korean localization through next-intl and messages/.
- Preserve existing Supabase functionality, database access patterns, and API contracts.
- Allow direct frontend access to Supabase where securely supported. Enforce RLS and account membership; keep privileged operations and credentials on trusted servers.
- Reuse existing migrations, RPCs, storage policies, and Realtime subscriptions. Maintain clear data ownership and a single authoritative source of truth.
- Preserve the public REST API and MCP server contracts, including API key scopes, revocation, response envelopes, and write restrictions.
- Do not introduce another UI framework, unnecessary intermediary services, or unrelated architectural migrations without approval.
- Adapt technical guidance to actual installed versions and deployment architecture.
- Prefer modern native browser capabilities where appropriate. Default to Baseline Widely Available and retain necessary fallbacks.
- Do not replace working implementations merely because newer technology exists.
- Use Modern Web Guidance legacy scanning only for requested broad modernization.

## Peter2 Reliability and Performance

CRM and messaging operations prioritize speed, correctness, and reliability.

Consider concurrent operators, duplicate actions, race conditions, mobile browser suspension, Realtime reconnection, missed events, stale state, network interruptions, partial failures, and recovery.

Preserve existing synchronization and recovery mechanisms. Never silently present stale information as current.

Avoid unnecessary polling, duplicate subscriptions, network requests, database queries, rendering, and client-side JavaScript.

Protect contact, conversation, message, broadcast, and automation integrity through appropriate validation, transactions, idempotency, and reconciliation.

Consider large contact lists, imports, broadcast audiences, concurrent conversations, and resource consumption. Preserve pagination, incremental counters, and existing retry mechanisms. Ensure background processing is bounded, recoverable, and observable.

Use safe, backward-compatible migrations that preserve existing data.

Measure actual bottlenecks before substantial performance refactoring. Avoid premature optimization.

## WhatsApp and Broadcast Integrity

- Consult current official Meta documentation for affected WhatsApp API behavior, policies, pricing, permissions, and supported message types. Verify the configured API version and actual account capabilities; do not invent provider behavior or assume a universal price or limit.
- Preserve manual connection, Embedded Signup, and coexistence behavior. Verify SDK initialization, domain configuration, build-time public variables, server-only secrets, callback validation, and token exchange when relevant.
- Preserve webhook signature verification, account routing, message identity, delivery/read/failure statuses, and idempotent handling of retries, duplicates, and out-of-order events.
- Preserve template approval, language, category, variables, media, scheduling, and cancellation semantics. Respect the customer service window, applicable opt-in and opt-out requirements, and Meta rate limits.
- Prevent duplicate or unintended sends, incorrect recipient selection, invalid template submissions, automation loops, and inaccurate broadcast counts. Do not confuse an accepted request with successful delivery.
- Preserve coexistence echo behavior; do not treat outbound echoes as inbound triggers for automations, flows, or AI auto-replies.
- Preserve the existing scheduler, broadcast recovery, retry, and automation execution mechanisms. Do not resend historical messages or change scheduled campaigns as a side effect of maintenance.
- Preserve accurate recipient-level engagement and reply attribution; verify message IDs, timestamps, button clicks, and status transitions where relevant.
- Use synthetic contacts, mocked Meta responses, and isolated development environments. Never send real messages, launch broadcasts, or submit live templates as a side effect of testing.

## Contact and Phone Number Integrity

Follow docs/phone-number-standardization.md and the existing shared country-aware formatter. Reuse the same rules across contact forms, imports, API endpoints, inbound webhooks, broadcast audiences, and template phone buttons.

- Store canonical international numbers with a leading +. Respect explicit international prefixes and the configured default country for unmarked national numbers. Preserve significant leading zeros where required by the numbering plan.
- Convert to Meta's required digits-only representation at the send boundary. Do not normalize Meta phone-number IDs as phone numbers.
- Preserve conversion provenance, account-scoped deduplication, contact history, and associated conversations, messages, tags, notes, custom fields, and flow state.
- Preserve historical attempted broadcast numbers and send records. Do not silently rewrite historical evidence, invent destinations, or enqueue/resend messages during normalization or migration.
- Verify import previews and saved values agree. Test international inputs, ambiguous or invalid numbers, duplicate contacts, configurable defaults, and migration compatibility.

## Security and Permissions

Use relevant Strix guidance for security-sensitive changes, including authentication, authorization, tenant isolation, account membership and roles, RLS, API keys, MCP permissions, public endpoints, Meta webhooks, message content, file uploads, encrypted credentials, and sensitive data.

Enforce server-side authorization, input validation, parameterized queries, least privilege, rate limits, and appropriate resource constraints. Preserve scoped API keys, storage policies, webhook verification, and account isolation across queries, RPCs, Realtime, background jobs, and service-role operations.

Protect contact information, conversation content, media, Meta credentials, and AI provider keys. Preserve encrypted credential storage and human handoff for AI auto-replies. Do not send private CRM data to unapproved external providers. Do not invoke autonomous AI workflows for development; the Single-Agent Execution restriction does not prohibit maintaining Peter2’s existing product-level AI features.

Perform passive defensive code review during ordinary development.

Active penetration testing requires explicit authorization, defined scope, and an approved target. Prefer isolated development or staging environments and synthetic data.

Never automatically scan production, expose credentials or contact and conversation data, modify production data, upload proprietary code to external services, grant privileged access, or execute destructive testing.

Validate security findings, implement authorized fixes, and add regression coverage. Strix supplements rather than replaces secure development and testing.

Never rely on frontend validation or hidden controls for authorization.

Do not install unreviewed tools, connect external services, or bypass security restrictions without authorization.

Excluded tools: Trail of Bits, Figma MCP, and Supabase MCP.

## Definition of Done

Successful compilation alone does not establish correctness or design quality.

Before claiming completion:

1. Run relevant existing tests and add regression coverage where appropriate.
2. Run applicable lint and build checks.
3. Review the actual diff for correctness, security, unnecessary changes, duplication, and regressions.
4. For every task involving UI/UX, follow the Mandatory UI/UX Design requirements, render the affected interface, and inspect relevant desktop/mobile screenshots and themes when supported.
5. Exercise the actual user journey, including relevant edge cases, validation, permissions, and failure states.
6. For every task involving UI/UX, critique the rendered interface using appropriate design skills, fix significant issues within the approved scope, and recheck; report any verification blockers.
7. Inspect relevant browser console errors and failed requests.
8. Verify frontend/backend integration, affected API contracts, account isolation, database integrity, and migration safety when relevant.
9. Perform focused security review and performance measurement when relevant.

Use the existing npm scripts for Vitest, ESLint, TypeScript, and production builds. Run relevant tests and `npm run lint`, `npm run typecheck`, and `npm run build` when applicable. Test affected messaging and automation workflows with fixtures, including duplicates, retries, failure states, and permissions. Distinguish pre-existing failures from regressions.

Use bounded refinement passes.

Never claim tests, browser verification, security checks, skill execution, or performance improvements without evidence.

If a required skill, runtime, browser, dependency, or environment is unavailable, report the limitation and use a supported alternative when possible.

## Git

- Always fetch the latest `origin/dev` before starting implementation.
- Always create a new branch from the latest `origin/dev` for each newly approved implementation task.
- Use the branch naming format `feat/<feature-name>` with a concise, descriptive name in lowercase kebab-case, regardless of whether the task is a feature, bug fix, refactor, or other change.
- Never implement or commit changes directly on `dev` or `main` unless instructed.
- Continue follow-up changes to the same approved task on its existing feature branch. Create a new branch for a new task.
- Always commit and immediately push each completed and verified feature or fix to its feature branch. Do not wait for another confirmation or until all other tasks are complete.
- Push any remaining completed and verified commits before ending the session or reporting completion. A local commit alone is not completion.
- Verify that each pushed commit is present on the corresponding remote feature branch. If pushing fails, investigate and resolve safe, in-scope causes, then retry. If blocked by permissions, conflicts, network restrictions, or platform limitations, report the exact blocker and unpushed commits; never claim a push succeeded without verification.
- Never merge into `dev` or `main` without explicit user approval.
- Never force-push, bypass branch protections, commit unrelated user changes, or deploy to production without authorization.
- Do not create additional branches or worktrees beyond the required feature branch unless instructed.
- Respect platform-required isolation and existing user changes.
- Use one commit per feature or fix.
- Use Conventional Commits with appropriate scope.
- No attribution or Co-Authored-By lines.
- Preserve generated revert messages.
- Preserve automatically generated merge commit messages exactly. Do not customize, rewrite, or replace them.

## Replies

Keep replies short, plain, and relevant.

At completion, briefly report skills used, changes, important decisions, verification results, and remaining blockers.

Always include a **Required user actions** section in the final report. Identify every remaining setup, configuration, credential, permission, migration, deployment, external-service, or other manual action necessary for the approved changes to work that the agent cannot perform. For each action, explain why user intervention is necessary, provide exact actionable steps (including relevant commands, file paths, settings, and prerequisites where applicable), and explain how to verify success. Use placeholders for secrets; never expose secret values. Distinguish required actions from optional recommendations. If no user action is required, explicitly state "No user action required." Do not silently omit incomplete setup or claim that unverified configuration is operational.

Distinguish verified results from assumptions and follow the reporting requirements of invoked skills.
