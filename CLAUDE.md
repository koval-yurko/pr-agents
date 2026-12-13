# Project rules

## Documentation

- Do not use short ID labels in documents, for example `ST-10`, `CR-23`, `SP-4`, `FE-9`, `AP-8`, `IX-2`, `E4` or `S7`. A reader cannot understand them without a lookup.
- Name the thing in clear words instead, for example "Steward: human review comments", "Reviewer local mode", "epic: Steward complete", "spike: eval run and storage".
- In a list of requirements, start each item with its bold name, for example `**Human review comment.**`, not with an ID.
- To point to another part of a document, use the section name or a Markdown link to its heading, not a number.
- Section numbers in headings ("## 6.4 Feedback and evals") are allowed, but a reference in the text uses the section name.
- Keep code, file names, commands and product names exactly as they are.

## Project operations

- Do Supabase migrations, sandbox secrets and live sandbox tests yourself. Use the `platform-ops` skill in `.claude/skills/`. Do not hand these steps to the user.
- Never print, commit or post a key. `.env` holds the keys and Git ignores it.
