<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Working rules

## Code
- Keep it simple. Use the simplest approach that does the job. No complex solution for something simple.
- Do not add features nobody asked for. If you think of a useful extra, suggest it and ask for permission before building it.
- Write few comments. Only comment when the reason is not obvious from the code. Keep them short.
- Use the latest version of every dependency.
- Don't create a new function or variable whose only purpose is to call or forward to an existing similar one. Call the existing function or variable directly. Only introduce a new abstraction when it adds real behavior, such as logic or a distinct responsibility. A renamed pass-through or only changing the return type/value doesn't count.
- If you create new feature or fixing bug, always check if there is any existing component that can be used for it. Always reuse, don't reinvent the wheel.

## Git
- Always commit and push directly to the `dev` branch. Do not create or use any other branch unless told to.
- One commit per feature or fix.
- Use Conventional Commits and feature/location/scope in parentheses (feat(sheet):, fix(attendees):, refactor:, docs:, chore:).
- No attribution and no Co-Authored-By lines in commits or pull requests.
- if you revert a commit, don't change the message of it.

## Replies
- Keep replies short and in plain, simple language.
- Avoid technical jargon. If a technical term is needed, explain it in a few simple words.
- Do not explain more than needed.

