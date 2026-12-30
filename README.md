# Inventory Server

Shopify inventory conversion service for Sam's Nail Supply.

This project manages paired Shopify inventory items:

- base-unit SKU
- case SKU
- units per case
- per-location conversion preview and controlled inventory adjustment

No Shopify access tokens or other credentials should be stored in this repository or in Google Sheets. Use encrypted environment variables or the Shopify app session store.

## Controlled conversion workflow

Use Node 22.13+ or Node 24 with the built-in SQLite module. Run `npm ci`, `npm run build`, and `npm test`. All tests use synthetic data and fake transports.

1. The trusted server loads a verified `StoreBinding` from its own configuration. Bind the same Shopify shop to the authenticated transport and the gateway constructor. Use the numeric location ID, the verified ConnectPOS counterpart, and a unique allowlist of case and unit SKUs, inventory item IDs, pack sizes and reserves. Never accept these trust decisions from a customer request.
2. Call `previewConversion` or `previewBatchConversions` with the binding, a server-authenticated requester and current policy. These calls read inventory only. Display the store, SKU pair, pack size, both original counts, proposed deltas, resulting counts, reason and preview ID. Blocked rows have no new saved preview. Investigate negative quantities physically.
3. Use one shared, access-controlled, file-backed `SqlitePreviewStore` per installation. Keep its database outside source control and back it up. The memory store is for tests only. Do not use independent databases for multiple replicas. The file-backed store serializes approvals at each shop/location and invalidates overlapping previews after success.
4. The host must implement `authorize` against authenticated, server-side approval records. Match the person, preview ID and observed physical counts to the exact snapshot, check the person's role, then require an explicit approval. Do not implement this callback by trusting submitted booleans. Recheck the current binding. The service claims the preview, rereads both inventory levels, rejects stale or older-than-five-minute snapshots, and submits both changes in a single request. There is no automatic retry.
5. The SQLite event log retains the actor, timestamp, status, snapshot, planned changes, expected balance and returned reference. A planned balance is not evidence of the physical balance. Read back both items after a confirmed change. The local reservation protects this service only. Other inventory clients can change stock between read and write.

## Reconciliation and rollback

Pause writes if the provider outcome is unclear. Compare the saved reference URI and both original counts with the provider's adjustment history and a physical recount. Preserve the log. Only a trusted operator with independent evidence should resolve an applying reservation through the store's finish operation. Record a confirmed adjustment as applied with its verified reference. Record a provably unsubmitted change as stale. Leave uncertain outcomes blocked. Never replay an old approval.

If a confirmed adjustment needs reversal, review intervening sales and transfers first. Prepare a separate compensating change using fresh counts, referenced to the original adjustment. Verify the physical counts, obtain explicit owner approval and reconcile again. Do not blindly restore a historical balance.

This library has no hosted approval UI or supplied production authorizer. Before production use, integrate access control, live location verification, reconciliation, durable backups, and provider-version testing. No live provider calls are needed for CI.
