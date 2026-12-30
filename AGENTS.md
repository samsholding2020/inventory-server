# Inventory engine operating rules

- Codex reviews and tests changes. External AI workers provide recommendations only.
- Keep product colors, case and base SKUs, inventory IDs, and physical location bindings exact. Never infer substitutes. Treat negative inventory as an exception for investigation.
- Use synthetic fixtures and mock transports in tests. Never copy credentials, customer records, actual counts, private installers or local database files into the repository.
- Require a saved dry run, a verified count, an authenticated human decision and an atomic reservation before any write. Fail closed when the outcome is unknown. Never retry an uncertain adjustment automatically.
- Run the TypeScript build and complete test suite before review. A passing suite does not authorize rollout or live Shopify writes. Those require explicit owner approval.
