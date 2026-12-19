---
name: conversation-to-skill
description: "Extract a repeatable workflow from a conversation when explicitly asked to turn that thread into a skill. Skip one-off summaries, personal notes and routine execution."
---

# Conversation to skill

This compatibility package supports existing installations. In a new Rudder
organization, use `skill-creator` for creation and iteration.

## Extract the decisions

1. Read the thread and identify the recurring job, trigger, inputs and result.
   Keep corrections that changed a decision. Remove private data, temporary
   paths and tools that were incidental to the task.
2. Test the abstraction against a second case. For example, a release review
   may require matching a checksum with the selected artifact. A particular
   version number or a one-time permission to publish belongs to the old run.
3. Inspect existing skills for the same trigger. Improve the owning package
   when appropriate. If there is no repeatable procedure, explain what is
   missing and keep the one-off record in its original context.
4. Confirm the destination before writing. Ask only about gaps that affect
   ownership, permission or the success criteria.

## Choose ownership

- In Rudder, place a private package in `$AGENT_HOME/skills/<slug>/`.
  For explicit team sharing with management permission, inspect existing
  entries, place the package under `$RUDDER_ORG_SKILLS_DIR/<slug>/` and use
  `rudder skill import` to register it. Never overwrite a collision silently.
- Enable only when authorized. Use `rudder agent skills enable` with the
  intended agent and selection reference. Read back the Skills snapshot.
  Installed but disabled skills will not load on future runs.
- Outside Rudder, follow the host's project or personal skill conventions.
  See [host compatibility](references/compatibility.md). Never write into a
  bundled package or a transient runtime mount.

## Write and verify

Write `SKILL.md` with a matching slug and trigger description. Explain the
smallest sequence that produces a verifiable result, including when to stop
or recover. Put repeated deterministic work in scripts and long guidance in
references. Keep supporting files inside the package.

Validate the package. Exercise a realistic request, a changed input and a
near miss. Check that the draft preserves essential judgment without carrying
over authorization from the original thread. For comparisons use the
[evaluation suite](references/evaluation-suite.md) and
[schemas](references/schemas.md). For routing problems use
[description optimization](references/description-optimization.md).

Report the destination, package contents, checks performed and remaining
uncertainty. Distinguish files created, installed selection and observed use.
