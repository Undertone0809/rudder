# Deep research for Rudder

This is the repository copy of the [upstream deep research skill](https://github.com/199-biotechnologies/claude-deep-research-skill).
It is an organization-managed community preset. Check which version and
selection the Agent actually receives before evaluating a run. Updating
this repository alone does not demonstrate a change in an existing workspace.

Start with [SKILL.md](SKILL.md). A useful test is to compare two tools for
a given workload, give the cost assumptions, and identify evidence that
could change the recommendation. A single fact lookup should stay outside
this workflow.

- [Methodology](reference/methodology.md) covers source selection and critique.
- [Report assembly](reference/report-assembly.md) covers files and citations.
- [Quality checks](reference/quality-gates.md) distinguish human review,
  structure validation and network-dependent citation checks.
- [Optional export](reference/html-generation.md) covers HTML and PDF.

Use only tools available to the current run. The Python helpers are optional
for inline answers. Review `requirements.txt` before using a helper. No
provider-specific home directory or separate agent installation is required.

## Upstream version history

| Version | Date | Changes |
|---------|------|---------|
| 2.3.2 | 2026-04-05 | Case-grounded readability improvements across skill instructions, templates, and validation heuristics |
| 2.3.1 | 2026-03-19 | Template/validator harmonization, structured evidence, critique loop-back, multi-persona red teaming |
| 2.3 | 2026-03-19 | Contract harmonization, search-cli integration, dynamic year detection, disk-persisted citations, validation loops |
| 2.2 | 2025-11-05 | Auto-continuation system for unlimited length |
| 2.1 | 2025-11-05 | Progressive file assembly |
| 1.0 | 2025-11-04 | Initial release |

## License

MIT - modify as needed for your workflow.
