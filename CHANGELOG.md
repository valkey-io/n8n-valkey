# Changelog

## 0.1.0

- The **Valkey Vector Store** node: Insert Documents, Get Many, Retrieve as Vector Store and Retrieve as Tool. Documents are stored as Valkey hashes (the default) or as JSON documents (option **Storage Type**, needs the valkey-json module), without TEXT fields.
- The **Valkey API** credential (host, port, username, password, TLS, Cluster Mode, database number) with a connection test.
- Standalone and cluster-mode servers: enable **Cluster Mode** in the credential to connect with a cluster client.
- A Cluster Mode credential used against a standalone server gives a clear error instead of a raw connection error.
- Metadata fields indexed as TAG or NUMERIC, with a Metadata Filter in the retrieve modes; the operator defaults to one that fits the field type.
- Text that is a plain number (such as `2024`) in a NUMERIC metadata field is stored as a number on Insert and Update; other text is rejected.
- Delete Index and Documents option that drops the index and deletes its documents before inserting, and logs the number of deleted keys.
- Update Documents mode, which replaces the document with a given ID with a newly embedded one, or creates it if none exists (an upsert by ID); and an ID Metadata Field option that applies the same by-ID behaviour to Insert, storing each document under the ID from the named metadata field instead of a random one so re-inserting the same ID overwrites it rather than adding a duplicate.
- A failed index check (timeout, auth error, missing permission) is reported as the real error instead of "index does not exist".
- Known limit: with Storage Type JSON, TAG and NUMERIC metadata filters fail on valkey-search 1.0.x (for example `valkey-bundle` 8.1.x) in cluster mode. Use HASH there.
