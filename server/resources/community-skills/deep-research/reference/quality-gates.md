# Research quality checks

Read each material source and confirm it supports the nearby claim at the
stated date and scope. Check dates, units and arithmetic. Attribute estimates,
distinguish inference from reported results and explain counterevidence.
Remove any fabricated or unsupported citation. Preserve visible uncertainty
when a finding relies on a single source.

For full reports aim for at least ten relevant sources and independent
corroboration for each major claim. Explain meaningful gaps. Never pad a
bibliography with duplicates or irrelevant links to meet a quota.

## Local checks

When using the full template, run the structural validator from the skill
root with `REPORT` set to the Markdown file.

```sh
python3 -B scripts/validate_report.py --report "$REPORT"
```

It checks sections, citation markers, bibliography, placeholders, truncation,
length, source counts, links and concrete examples. Read warnings as well as
the exit status. Custom formats and non-English headings can need manual
checks. Never claim a skipped or failing check passed.

## Network checks

The citation checker makes external requests. Use it only for reviewed public
references when permitted. Exclude private links, internal destinations and
URLs carrying credentials. For sensitive reports use authorized manual review.

```sh
python3 -B scripts/verify_citations.py --report "$REPORT" --strict
```

Default mode can exit successfully with unverified references. Even strict
mode cannot establish whether the cited text supports a claim. Inspect each
flag, repair the citation or qualify the claim, and repeat affected checks.
Report which links were inaccessible and which checks actually ran.
