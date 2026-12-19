# Optional HTML and PDF reports

Use the [HTML template](../templates/mckinsey_report_template.html) when
requested. Inspect the Markdown and remove unsafe markup, active embeds,
private links and external assets before conversion. The converter is a
formatting helper and does not sanitize untrusted input.

From the skill root, use the Python function for the full document. Running
the converter directly prints truncated previews. Move any appendix before
the single `## Bibliography` heading in the conversion input so the helper
does not interpret later sections as bibliography entries.

```python
from pathlib import Path
from scripts.md_to_html import convert_markdown_to_html

content, bibliography = convert_markdown_to_html(Path(report).read_text(encoding="utf-8"))
```

Fill `{{CONTENT}}` and `{{BIBLIOGRAPHY}}` with the two results. Set
`{{TITLE}}`, `{{DATE}}`, `{{SOURCE_COUNT}}` and `{{METRICS_DASHBOARD}}`
using verified report data. Escape inserted text. Leave the metrics area
empty if there are no meaningful numbers. Confirm no placeholders remain.

```sh
python3 -B scripts/verify_html.py --html "$HTML" --md "$REPORT"
```

For PDF, consult [print guidance](weasyprint_guidelines.md) and run
`weasyprint "$HTML" "$PDF"` if installed and permitted. Inspect the rendered
result for missing sections, page breaks, tables and citations. Return only
verified files in the requested destination. Do not launch a desktop viewer
as a side effect of report generation.
