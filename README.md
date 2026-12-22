# Valkey Vector Store for n8n

An n8n community node that uses [Valkey](https://valkey.io/) with the ValkeySearch module as a vector store for AI workflows: semantic search, retrieval-augmented generation (RAG) and agent tools.

## Scope

This node is for **self-hosted n8n users who want to use Valkey with the
[Valkey Search](https://valkey.io/topics/search/) module as a vector store** — storing
embeddings in Valkey and querying them from n8n's AI/LangChain nodes (Insert, retrieve, and
retrieve-as-tool workflows).

In scope:

- Connecting to a Valkey server (standalone or cluster mode) that has the Valkey Search module
  loaded, for example the `valkey/valkey-bundle` image.
- Storing documents as Valkey hashes (the default) or as JSON documents (option **Storage Type**,
  needs the valkey-json module), and indexing metadata as TAG or NUMERIC fields for filtering.
- The self-hosted path with no cloud account required. Managed services that provide Valkey
  Search may be documented as clearly labeled optional sections.

Out of scope:

- Valkey servers without the Valkey Search module (the node needs `FT.*` commands).
- Full-text search and `TEXT` fields; only vector search with TAG/NUMERIC metadata filters is
  supported.
- Being a general-purpose Valkey client — this node is specifically a vector store for n8n.
- Vector stores other than Valkey, and non-n8n integrations.

n8n's Redis Vector Store node does not work with Valkey because it creates `TEXT` index fields, which ValkeySearch rejects (`Unknown argument 'TEXT'`, [n8n issue #21361](https://github.com/n8n-io/n8n/issues/21361)). This node stores documents without any `TEXT` field. It is built on [`@langchain/valkey`](https://github.com/valkey-io/langchainjs-valkey).

- [Installation](#installation)
- [Requirements and limitations](#requirements-and-limitations)
- [Credentials](#credentials)
- [Operation modes](#operation-modes)
- [Options](#options)
  - [Storage Type](#storage-type)
- [Metadata fields and filtering](#metadata-fields-and-filtering)
- [Document IDs and Update](#document-ids-and-update)
- [Errors](#errors)
- [Setup: self-hosted Valkey](#setup-self-hosted-valkey)
- [Setup: managed/hosted Valkey](#setup-managedhosted-valkey)
- [Setup: AWS ElastiCache for Valkey](#setup-aws-elasticache-for-valkey)
- [Troubleshooting](#troubleshooting)

## Installation

Self-hosted n8n only. In n8n, go to **Settings > Community Nodes > Install** and enter `n8n-nodes-valkey-vector-store`. See the [n8n community node installation guide](https://docs.n8n.io/integrations/community-nodes/installation/).

The package depends on `@valkey/valkey-glide`, which ships a native binary. Prebuilt binaries exist for Linux x64 and arm64 (glibc and musl, which covers the `n8nio/n8n` Docker image) and macOS. **Windows is not supported**: the node does not load on n8n installed with npm on Windows. Because of the runtime dependencies, the package is not eligible for n8n Cloud verification.

## Requirements and limitations

- Valkey with the ValkeySearch module. CI tests two `valkey/valkey-bundle` images: `8.1.11` (ValkeySearch 1.0.x) and `9.1.4` (ValkeySearch 1.2.x). Amazon ElastiCache for Valkey 8.2 and 9.2 (node-based, cluster mode disabled and enabled) was tested by hand in December 2026. See [Setup: AWS ElastiCache for Valkey](#setup-aws-elasticache-for-valkey). CI does not test ElastiCache.
- **Standalone and cluster mode.** Enable **Cluster Mode** in the credential to connect to a cluster-mode server.
- **Storage Type: HASH (default) or JSON.** With HASH, each document is a Valkey hash. With JSON, each document is a JSON document and the index is created `ON JSON`. JSON needs the valkey-json module on the server. The `valkey/valkey-bundle` images include it. See [Storage Type](#storage-type).
- **JSON metadata filters on valkey-search 1.0.x in cluster mode.** TAG and NUMERIC metadata filters on a JSON index fail on valkey-search 1.0.x (for example `valkey-bundle` 8.1.x) in cluster mode. See [Storage Type](#storage-type). Use HASH on such servers.
- **One connection per call.** The node opens a new connection for each item in Get Many and Update, each call of Retrieve as Tool, and each insert batch (200 documents by default). Each connection runs one `INFO cluster` check and at least one `FT.INFO` read on the index, and it is closed when the call ends. Retrieve as Vector Store uses one connection for the whole run. n8n gives the node no end-of-execution hook for the other modes, so the node does not keep connections open between calls. This keeps the index check fresh and avoids leaked connections. For large Get Many or Update runs, or a server with a low connection limit, expect extra connection churn.
- **No TEXT fields and no full-text search.** Only the vector is indexed by default; metadata can be indexed as TAG or NUMERIC.

## Credentials

Create a **Valkey API** credential:

| Field | Default | Notes |
|---|---|---|
| Cluster Mode | off | Turn on to connect to a cluster-mode server. Database Number is ignored, because a cluster has no logical databases. |
| Host | | Required. For a cluster, use any node or the configuration endpoint. |
| Port | 6379 | |
| Username | | ACL user. Empty uses the default user. See [ACL user permissions](#acl-user-permissions). |
| Password | | Stored as a secret |
| SSL/TLS | on | Required when the server has in-transit encryption enabled. Turn it off for a local server without TLS, for example the self-hosted Docker example. |
| Database Number | 0 | Logical database to select. Hidden and ignored when Cluster Mode is on. |

**Test connection** connects with these settings, runs `PING`, and shows the server's error if it fails. It times out after a few seconds rather than hanging, for example when the server needs TLS and TLS is off.

### ACL user permissions

The node runs `INFO` when it connects, to check the cluster mode. `INFO` is in the `@dangerous` ACL category. A user with `-@dangerous` must be allowed it, for example with `+info`. The user also needs the commands for the operations you use: the `FT.*` search commands (`FT.CREATE`, `FT.INFO`, `FT.SEARCH`, `FT.DROPINDEX`), the key write commands (`HSET`, and `JSON.SET` with Storage Type JSON), `DEL`, and `SCAN` with `UNLINK` for Delete Index and Documents. The credential test uses `PING`, and in cluster mode, creating an index also uses `CLUSTER NODES`.

## Operation modes

| Mode | What it does |
|---|---|
| Insert Documents | Embeds documents from a Document Loader with the connected Embeddings node and stores them. Creates the index if it does not exist. |
| Get Many | Similarity search for a prompt; outputs the closest documents with content, metadata (including the document ID when ID Metadata Field is set) and score. |
| Retrieve Documents (As Vector Store for Chain/Tool) | Connects the store to a retriever or chain. |
| Retrieve Documents (As Tool for AI Agent) | Exposes the store as a tool the agent calls with a query. |
| Update Documents | Replaces the document with the given ID with a newly embedded one, or creates it if there is none. See [Document IDs and Update](#document-ids-and-update). |

## Options

These **Index Options** must be the same in every node that uses an index:

| Option | Default | Description |
|---|---|---|
| Key Prefix | `doc:<index name>:` | Keys the documents are stored under. The index covers this prefix. When the index name contains `:`, a Key Prefix is required, because the default prefix could otherwise overlap the prefix of another index. |
| Content Key | `content` | Hash field (JSON field with Storage Type JSON) holding the document text |
| Metadata Key | `metadata` | Hash field holding the metadata as JSON (with Storage Type JSON, the JSON field holding the metadata object) |
| Embedding Key | `content_vector` | Hash field (JSON field with Storage Type JSON) holding the embedding |
| Storage Type | HASH | HASH or JSON. How each document is stored. JSON needs the valkey-json module on the server. See [Storage Type](#storage-type). |
| Distance Metric | Cosine | Cosine, Euclidean (L2) or Inner Product (IP) |
| ID Metadata Field | empty (random IDs) | Metadata field whose value is each document's ID. See [Document IDs and Update](#document-ids-and-update). |

The Content Key, Metadata Key and Embedding Key must be different from each other.

**Insert Options:**

| Option | Default | Description |
|---|---|---|
| Vector Algorithm | HNSW | HNSW or FLAT. Only used when the index is created. |
| TTL (Seconds) | 0 (never) | Expire each inserted document |
| Delete Index and Documents | off | Delete the index **and all of its documents** (every key under the prefix the index was built with), then insert. **Permanently deletes data.** This happens once per run, after the first batch has been embedded, so an embeddings failure leaves the old data intact. If the insert fails after the delete, the old data is not restored. If the delete itself fails partway (for example a lost connection), the index is kept and the error says how many keys were deleted; run the node again to finish. The node logs how many keys it deleted, and the error text of a failed insert after the delete includes the count. |

The vector dimension is taken from the connected Embeddings model when the index is created.

The index schema is fixed when the index is created. To change it (another embeddings model, metric or metadata fields), use **Delete Index and Documents**, or a new index name and key prefix.

### Storage Type

**Storage Type** is an Index Option and has two values:

- **HASH** (default). Each document is a Valkey hash. The embedding is stored as binary and the metadata as a JSON string in one hash field. Indexes made by earlier versions of this node are HASH indexes.
- **JSON**. Each document is a JSON document, written with `JSON.SET`, and the index is created `ON JSON`. The document holds the content as a string, the metadata as an object and the embedding as an array of numbers, under the Content Key, Metadata Key and Embedding Key. The server needs the valkey-json module (the `valkey/valkey-bundle` images include it). Metadata fields that you index as TAG or NUMERIC use the attribute name `metadata_<name>` in the index (with the default Metadata Key), without a dot.

Use the same Storage Type in every node that uses an index. If the Storage Type does not match the data type of an existing index, the node stops with an error, in both directions. To change the storage of an index, use **Delete Index and Documents**, or a new index name and key prefix.

Limits of JSON storage:

- **Metadata filters in cluster mode on valkey-search 1.0.x.** On valkey-search 1.0.x in cluster mode, a TAG or NUMERIC metadata filter on a JSON index fails with `Index field '$.metadata.<name>' not exists`. Tested: `valkey-bundle` 8.1.11 (valkey-search 1.0.3) in cluster mode fails. It works in standalone mode on 8.1.11, and in standalone and cluster mode on `valkey-bundle` 9.1.4 (valkey-search 1.2.x). The integration tests, with both storage types, passed on node-based Amazon ElastiCache for Valkey 8.2.0 and 9.2.0 with cluster mode enabled, so the filters were not affected there. On a server that is affected, use Storage Type HASH.
- **TAG fields cannot hold arrays.** With JSON, valkey-search does not find a document whose TAG field has an array value. The node therefore stops an insert whose TAG field has an array value (error code `invalid-metadata`). Use a comma-separated string, for example `a,b`, which is indexed as the tags `a` and `b`. Or use Storage Type HASH.
- **Search results include the embedding.** This applies to JSON storage only. With JSON, each search hit returns the whole stored document, including the embedding, so the reply grows with the embedding dimension. The node reads only the content and the metadata, but the whole document still crosses the network. If payload size matters, for example with a high Top K or a remote server, use Storage Type HASH.

### Result order

Get Many and the retrieve modes return the closest documents first, with both storage types. valkey-search 1.0.x in cluster mode returns the nearest-neighbor results farthest first, so the node sorts the results by score in the client.

### Using Delete Index and Documents safely

- **Use it only on indexes this node created.** It deletes every key under the index's key prefixes, whatever type the key is or whichever application wrote it. An index made by another tool can cover other kinds of keys, such as JSON documents, and all of them are deleted.
- **Give each workflow its own index name and key prefix.** If two workflows share them, a document inserted by one while the other is running Delete Index and Documents can be left behind without an index, and the other run can recreate the index between the delete and the drop.
- **End the Key Prefix with a separator.** If the index no longer exists, the node deletes by the Key Prefix option, and a prefix is a plain string match: `kb` also matches `kb2:*`. In this case the node requires the prefix to end in a separator such as `:` and stops before it deletes anything. An existing index is always cleared by its own prefixes.
- **Do not leave it on in a workflow that adds documents over time.** It runs on every execution and replaces the index's contents each time.
- **Do not use it inside Loop Over Items.** It runs once each time the node runs, and a loop runs the node once for each pass. Each pass then deletes the documents of the earlier passes, and only the last pass is kept. Run the node once on all items, or put the clear in a first, separate Insert run that has the option on, and turn it off in the loop.

## Metadata fields and filtering

Every document's metadata is stored and returned with results. To **filter** on a field, declare it in **Metadata Fields to Index** on the Insert node before the index is created:

- **TAG**: exact match on strings or arrays of strings, ignoring letter case, for example `source`, `tenant`. Every element of an array must be a string; an insert whose TAG value is a number, a boolean, an object, or an array containing any of these fails. TAG fields that the node creates are case-insensitive, so `Acme` and `acme` match each other. An index created with `CASESENSITIVE` keeps that setting.
- **NUMERIC**: number ranges, for example `year`, `page`. A NUMERIC value given as text that is a plain number, such as `2024`, is stored as a number. Other text is rejected.

Only top-level metadata keys can be indexed. To filter on a nested value, copy it to a top-level key before inserting, for example `tenant` set to `{{ $json.customer.tenant }}` in the Default Data Loader's metadata.

When inserting into an existing index, the node writes every TAG and NUMERIC field defined by that index, regardless of the fields listed in **Metadata Fields to Index**. Documents added later therefore remain filterable on all indexed fields. Each field listed in **Metadata Fields to Index** must exist in the index with the same type; otherwise, the insert fails.

In the retrieve modes, **Metadata Filter** lists the index's TAG and NUMERIC fields. Each condition has one **Operator** list containing every operator; each operator applies to one field type:

| Field type | Operators |
|---|---|
| TAG | Is, Is Any Of (comma-separated values) |
| NUMERIC | Equals, Greater Than or Equal, Less Than or Equal, Between (inclusive) |

A new condition has **Operator** set to **Default for Field Type**, which uses Is for TAG fields and Greater Than or Equal for NUMERIC fields.

Conditions are combined with AND. Values accept expressions, for example `{{ $json.customerId }}`. In **Retrieve as Tool** mode the filter comes only from the node configuration; the agent cannot change it, which makes it suitable for tenant isolation when tenant values differ by more than letter case. TAG matching on node-created fields ignores case, so use lowercase or normalized IDs. You can also create the index yourself with `TAG CASESENSITIVE`. The node keeps that setting.

A TAG filter value cannot contain the field's separator, which is `,` unless the index defines another. Valkey stores such a value as several tags, so the value cannot match; the node stops with an error instead. To match any of several tags, use **Is Any Of**.

**Field** also accepts an expression that returns a field name, for example `{{ $json.field }}`. When the node runs, it checks each condition against the index: the field must be indexed, and the operator must belong to the field's type. A condition whose operator does not match, such as Is on a NUMERIC field, stops the run with an error that lists the valid operators.

## Document IDs and Update

By default each document gets a random ID, so inserting the same content twice stores it twice. Get Many returns the stored metadata only; a random ID is not included. Retrieve as Tool returns each document with its `id` when **Include Metadata** is on. To update documents by ID, set **ID Metadata Field** so the ID is part of the stored metadata, for example `{{ $json.document.metadata.doc_key }}`. Insert's output does not include random IDs, because n8n builds it before the IDs are created.

To use your own IDs, add the ID to each document's metadata in the Document Loader, for example `doc_key` = `{{ $json.faq_number }}`, and set **ID Metadata Field** in Index Options to `doc_key`. Then:

- Each document is stored under the Key Prefix plus its ID, for example `doc:my-docs:faq-1`. An ID that already starts with the Key Prefix is used as is.
- **Inserting an existing ID replaces that document** instead of adding a copy, so a workflow can be re-run to refresh its documents.
- Each document needs a unique, non-empty string or number ID. `1` and `"1"` are the same ID; IDs are not trimmed. A missing or repeated ID stops the insert. A text splitter makes several chunks with the same ID, so don't use one with this option.
- Turning the option on for an existing index leaves its documents with random IDs as they are; only new inserts use the metadata ID.

**Update Documents** writes one document per input item under the given ID (an upsert):

- **Content** is the text of the updated document, by default `{{ $json.text }}`. It is embedded and replaces the old content. Other fields of the input item are not stored.
- **Options > Metadata** sets the updated document's metadata as name/value pairs, for example `tenant` = `{{ $json.tenant }}`. n8n also adds its own `source` and `blobType` fields.
- The document is replaced whole: metadata fields you don't list are removed, including fields used in metadata filters. To keep a field, list it, for example with its value from a Get Many result: `{{ $('Get Many').item.json.document.metadata.tenant }}`.
- If no document has that ID, the update creates one under it, so check the ID: a typo adds a new document instead of failing. The index itself must already exist.
- The Update ID can be text or a number. A number is used as text: `123` is the same ID as `"123"`.
- With ID Metadata Field set, a missing ID field is filled in with the Update ID, and a different value stops the update.
- **TTL (Seconds)** under **Options** in Update mode sets the updated document's expiry. Its previous expiry is not kept, so leave it at 0 for no expiry, or set the same value as on insert.
- Update needs the document's ID. Without ID Metadata Field, the random ID is not in the Get Many output, so set ID Metadata Field before you insert if you plan to update documents.

## Errors

The node stops with an error instead of returning partial or empty results when something is wrong. Among others:

- The index does not exist (retrieve modes).
- The existing index does not match the node: another Storage Type, another key prefix, vector key, distance metric or dimension, or a declared metadata field missing.
- A filter names a field that is not indexed, uses an operator for the wrong type, or has a non-numeric NUMERIC value.
- A document's metadata does not match a declared field type. With Storage Type JSON, this includes a TAG field that has an array value.
- With ID Metadata Field set: a document's ID is missing, empty or repeated in one run.
- Update: the ID is empty or is not text or a number, or the ID field in the new metadata differs from it. Content is empty or not text, or an Options > Metadata field has no name, surrounding spaces, or appears twice.
- The Document Loader produced no documents.
- An insert failed partway; the error says how many documents were already written, and whether the index had been cleared.
- Cluster Mode does not match the server. The node tells you when the credential has Cluster Mode on but the server is standalone, or the reverse.
- Server errors (timeouts, authentication, ACL permissions) are shown as the server reported them. A user without `INFO` fails when it connects.

## Setup: self-hosted Valkey

Run Valkey with ValkeySearch, bound to localhost:

```bash
docker run -d --name valkey -p 127.0.0.1:6379:6379 valkey/valkey-bundle:latest
```

If n8n runs in Docker too, put both containers on one network and use the Valkey container name as the host. Set a password (`--requirepass` or an ACL user) for anything beyond local testing.

In n8n, create a Valkey API credential with host `localhost`, port `6379`, and SSL/TLS **off**. The credential default for SSL/TLS is on, and this Docker example has no TLS. Then build a workflow: **Default Data Loader** + an **Embeddings** node → **Valkey Vector Store** (Insert Documents).

## Setup: managed/hosted Valkey

1. Provision a managed Valkey server with the ValkeySearch module available. Amazon ElastiCache for Valkey 8.2 and 9.2 is supported (see the ElastiCache section below). CI tests `valkey-bundle` 8.1.11 and 9.1.4 (see [Requirements and limitations](#requirements-and-limitations)). Both standalone and cluster-mode servers are supported; enable **Cluster Mode** in the credential for a cluster-mode server.
2. Enable **in-transit encryption** and set up authentication (an ACL/RBAC user or AUTH token).
3. Run n8n in a network that can reach the server, and allow inbound TCP 6379 from n8n in the server's security group or firewall. Managed caches are typically not reachable from the internet.
4. Create a Valkey API credential: host = the server's endpoint (for a cluster, any node or the configuration endpoint), port `6379`, SSL/TLS **on**, and the username and password from step 2.

## Setup: AWS ElastiCache for Valkey

This section is optional. It is for users who run Valkey on [Amazon ElastiCache](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/search.html). The steps follow the AWS documentation. In December 2026 the project tested the node by hand on four node-based caches in one VPC: Valkey 8.2.0 and 9.2.0, each with cluster mode disabled and enabled (one `cache.m7g.large` node each, in-transit encryption on, AUTH token). n8n ran on an EC2 instance in the same VPC. The AUTH token path was tested; the RBAC user path was not. On all four caches, the Valkey API credential test, the integration tests (80 of 80) and the n8n workflow tests (24 of 24, which insert, run Get Many and use metadata filters) passed. ElastiCache allows 10 indexes on a node-based 8.2 cache (see below), so when you test, drop indexes you no longer need. For the Valkey versions that this node supports, see [Requirements and limitations](#requirements-and-limitations).

**What AWS documents for search** ([Search features and limits](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/search-features-limits.html)):

- Search is available on node-based clusters with Valkey 8.2 or later. A node-based cluster can be cluster mode disabled or cluster mode enabled. ElastiCache Serverless caches support search with Valkey 9.0 or later. These steps cover node-based clusters only.
- Search works on all instance types except nodes with data tiering. On `t3` and `t4g` nodes, you must increase the memory reserve (at least 50% for micro and 30% for small).
- Limits for node-based 8.2: 10 indexes, 50 fields in an index, and 128 as the largest K value in a vector (KNN) query. Use no more than 10 indexes, and set **Limit** (the number of results) to 128 or less.
- You can also upgrade an existing cluster to a Valkey version that supports search.

**Steps:**

1. Create a node-based Valkey cluster with engine version 8.2 or later. Cluster mode can be disabled or enabled. Put the cluster in a VPC. To use a cluster that exists, upgrade its engine version.
2. Turn on **in-transit encryption** (`TransitEncryptionEnabled`). AWS requires it for RBAC users and AUTH tokens. See [In-transit encryption](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html). Choose one way to authenticate:
   - **RBAC user.** AWS states that AUTH is superseded by RBAC. Create a user with engine `VALKEY`, a password, and an access string. Add the user to a user group with engine `VALKEY`. Assign the group to the cluster. The access string `on ~* +@all` gives full access to all keys and commands. A user needs access to all keys under the index's key prefix to use an index. The password must have 16 to 128 printable characters and must not contain `,` `"` `/` or `@`. See [RBAC](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html) and [Search security](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/search-features-limits.html#search-security).
   - **AUTH token.** Set `--auth-token` when you create the cluster. The token must have 16 to 128 printable characters. The only non-alphanumeric characters that AWS allows are `!`, `&`, `#`, `$`, `^`, `<`, `>` and `-`. See [AUTH](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/auth.html).
3. Run n8n in the same VPC as the cluster, or in a network that is connected to it (for example VPC peering, a transit gateway, VPN or Direct Connect). See [Access patterns for a cache in a VPC](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/elasticache-vpc-accessing.html).
4. In the cluster's security group, add an inbound rule: type Custom TCP, port `6379`, source the security group (or IP range) of the machine that runs n8n. See [Grant network access](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/set-up.html#elasticache-install-grant-access-VPN).
5. Find the endpoint in the ElastiCache console or with the AWS CLI. See [Finding connection endpoints](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Endpoints.html):
   - Cluster mode disabled: use the **Primary Endpoint**. For a cluster with one node, use the node endpoint. The node writes documents, so do not use the Reader Endpoint.
   - Cluster mode enabled: use the **Configuration Endpoint**.
6. In n8n, create a **Valkey API** credential:

| Field | Value |
|---|---|
| Cluster Mode | On for a cluster mode enabled cluster. Off for a cluster mode disabled cluster. |
| Host | The endpoint from step 5, without the port |
| Port | `6379` |
| Username | The RBAC user name. Leave it empty for an AUTH token. |
| Password | The RBAC user password, or the AUTH token |
| SSL/TLS | On (the default) |
| Database Number | `0` (the default). Not used when Cluster Mode is on. |

Click **Test connection** to check the credential. If the test times out, check the security group rule, the network path from n8n to the VPC, and that SSL/TLS is on.

HASH is the default Storage Type and works with these steps. Metadata filters on a JSON index can fail on valkey-search 1.0.x with cluster mode enabled. See [Storage Type](#storage-type).

## Troubleshooting

| Error | Cause |
|---|---|
| `The ValkeySearch module is not available on this server` | The server runs Valkey without ValkeySearch, for example the plain `valkey/valkey` image. Use `valkey/valkey-bundle` or another Valkey server with ValkeySearch loaded (see [Requirements and limitations](#requirements-and-limitations) for the tested versions). |
| `Index "…" uses JSON storage, but Storage Type is HASH. Set Storage Type to JSON to use this index, or recreate it.` | The index was created with Storage Type JSON, and the node has Storage Type HASH. Set Storage Type to JSON in the node, or recreate the index (see [Storage Type](#storage-type)). |
| `Index "…" uses HASH storage, but Storage Type is JSON. Set Storage Type to HASH to use this index, or recreate it.` | The index is a HASH index (for example made by an earlier version), and the node has Storage Type JSON. Set Storage Type to HASH, or recreate the index. |
| An error from the server when you insert with Storage Type JSON | The server may not have the valkey-json module. Use `valkey/valkey-bundle` or load valkey-json. The node shows the server's error as the server reported it, and has no special message for this case. |
| `Document N: metadata field "…" is indexed as TAG and has an array value. With Storage Type JSON a TAG array cannot be searched. …` | With Storage Type JSON, a TAG field cannot hold an array. Use a comma-separated string, or Storage Type HASH. |
| `Index field '$.metadata.<name>' not exists` | A TAG or NUMERIC metadata filter on a JSON index, on valkey-search 1.0.x in cluster mode. Use Storage Type HASH, or a server with valkey-search 1.2.x. See [Storage Type](#storage-type). |
| `Index "…" has vector dimension X, but the connected embeddings produce Y` | The Embeddings model differs from the one the index was built with. |
| Connection test times out | Check the host, port, security groups, and whether the server requires TLS. |

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for building, testing and the pre-commit hook.

## Resources

- [n8n community nodes](https://docs.n8n.io/integrations/#community-nodes)
- [Valkey Search](https://valkey.io/topics/search/)
- [`@langchain/valkey`](https://github.com/valkey-io/langchainjs-valkey)

## Version history

See [CHANGELOG.md](CHANGELOG.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

BSD 3-Clause — see [LICENSE](LICENSE).
