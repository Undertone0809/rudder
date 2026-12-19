# Assemble a research report

Use the [Markdown template](../templates/report_template.md) for a full report.
Adapt length to the reader's decision. For a short comparison, a table with
consistent criteria and a concise rationale may be sufficient.

## Choose the destination

Use the requested authorized destination. In a trusted local Rudder run,
write project reports under `$RUDDER_PROJECT_LIBRARY_ROOT`. Without project
context use `$RUDDER_ORG_WORKSPACE_ROOT/artifacts/YYYY-MM-DD/<conversation-title>/`.
In a restricted run use the available Library tools and relative locator.
Keep scratch work under `$RUDDER_RUNTIME_TMPDIR` when available. If no writable
destination is available, return the report inline and disclose the limitation.

## Build one source document

1. Maintain a source list with stable identifiers, title, author, date,
   locator and the claims supported. A local source ledger can help with
   long reports when storage is authorized.
2. Draft findings first. Link each material fact to its evidence and explain
   why it matters. Include contrary results and weak assumptions.
3. Add synthesis, limitations, recommendations and a method appendix. Write
   the summary last so it agrees with the evidence.
4. Reconcile references in both directions. Remove placeholders, sample
   numbers, unused sources and editing instructions. Apply the
   [quality checks](quality-gates.md) before converting to other formats.
5. Verify the files you deliver. For a Library file use
   `rudder library file ref "<library-relative-path>" --json` and return
   the generated `markdownLink`. Do not pass a filesystem path to `ref`.

For a multi-part report, use the [continuation checklist](continuation.md).
