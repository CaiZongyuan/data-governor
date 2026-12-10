# P5-03 S3 storage on Windows

OpenDAL streamed 64 MiB and 1 GiB objects through a private local RustFS bucket on the Windows x64 checkout at `91ff609`. The independent AWS SDK GET comparison matched every byte and the SHA-256 of both inputs. The 1 GiB transfer processes peaked at 170.6 MiB RSS for writes and 160.1 MiB for reads across five repetitions. DuckDB Neo `1.4.5-r.1` used its signed `httpfs` extension to query the same private Parquet after the local source file was deleted. [Storage design §8](../data-governor.md#8-storagecompute-与提交语义) · [P5-03 proof](../../examples/s3-proof/proof.mjs)

## Reproduce on Windows x64

Run from the repository root in PowerShell with Node 24 and npm. The runner uses a fresh temp directory and downloads the pinned native fixture tools and official extension. The proof creates its own second temp directory and removes that directory and its bucket data when it exits. Keep the runner directory for the command output and npm-generated dependency lock. The expected last line is `P5-03 S3 proof passed`. [RustFS release](https://github.com/rustfs/rustfs/releases/tag/1.0.7) · [MinIO Client release](https://github.com/minio/mc/releases/tag/RELEASE.2025-08-13T08-35-41Z) · [Official DuckDB artifact](https://extensions.duckdb.org/v1.4.5/windows_amd64/httpfs.duckdb_extension.gz)

```powershell
$proofRunner = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('p503-runner-' + [guid]::NewGuid().ToString('N')))
Copy-Item -LiteralPath (Get-ChildItem examples/s3-proof -Filter '*.mjs').FullName -Destination $proofRunner.FullName
npm --prefix $proofRunner.FullName install --registry https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --save-exact 'opendal@0.50.0' '@duckdb/node-api@1.4.5-r.1' '@aws-sdk/client-s3@3.1188.0'
if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }

function Get-ProofArtifact($url, $file, $sha256) {
  curl.exe --fail --location --silent --show-error $url --output $file
  if ($LASTEXITCODE -ne 0) { throw "Download failed for $url" }
  if ((Get-FileHash -LiteralPath $file).Hash -ne $sha256) { throw "SHA-256 mismatch for $file" }
}

$rustfsZip = Join-Path $proofRunner.FullName 'rustfs.zip'
$rustfsDir = Join-Path $proofRunner.FullName 'rustfs'
$mc = Join-Path $proofRunner.FullName 'mc.exe'
$httpfs = Join-Path $proofRunner.FullName 'httpfs.gz'
$mcTag = 'RELEASE.2025-08-13T08-35-41Z'
Get-ProofArtifact 'https://github.com/rustfs/rustfs/releases/download/1.0.7/rustfs-windows-x86_64-v1.0.7.zip' $rustfsZip 'd8f58a799836d964bd16440a042028d870130288b7c0c0924471983027d8dce8'
Get-ProofArtifact "https://github.com/minio/mc/releases/download/$mcTag/mc.windows-amd64.$mcTag.exe" $mc 'c8db13ebeda31497f354c0e950809db0ae9b2a2a69b8afee68c128c37300c157'
Get-ProofArtifact 'https://extensions.duckdb.org/v1.4.5/windows_amd64/httpfs.duckdb_extension.gz' $httpfs '5f55aa941d965b68526d3bd2b76cd912fe26eb1b276dba4c94708308656d4e82'
Expand-Archive -LiteralPath $rustfsZip -DestinationPath $rustfsDir
$rustfs = Join-Path $rustfsDir 'rustfs.exe'
& $rustfs --version
& $mc --version
npm --prefix $proofRunner.FullName ls --all
node (Join-Path $proofRunner.FullName 'proof.mjs') $rustfs $mc $httpfs 5 | Tee-Object -FilePath (Join-Path $proofRunner.FullName 'proof-output.txt')
if ($LASTEXITCODE -ne 0) { throw 'P5-03 proof failed' }
```

The proof launches `rustfs.exe server --address 127.0.0.1:<free-port> <temp-volume>` with a random bootstrap identity, console disabled, a fresh volume, `us-east-1`, and path-style S3 over loopback HTTP. It checks signed access to the empty server before creating a random `p503-…` bucket. The bootstrap identity creates a new user via `mc admin user add`, creates the policy via `mc admin policy create`, then attaches it via `mc admin policy attach`. The fixture user can access objects under `proof/`, list that prefix, and list multipart uploads in the fixture bucket. Its credentials live for the fixture’s lifetime and are passed to worker processes via IPC. The provider terminates and the volume is deleted on exit. [Fixture code and policy](../../examples/s3-proof/fixture.mjs)

## Runtime and licensing

| Component | Observed Windows x64 build |
| --- | --- |
| Host | Windows 11 Home China `10.0.26300`, Intel Core i7-12700H (14 cores, 20 logical CPUs), 31.73 GiB RAM |
| Node and npm | Node `v24.18.0`, N-API `10`, npm `12.0.2` |
| OpenDAL | `opendal` and `@opendal/lib-win32-x64-msvc` `0.50.0`. The prebuilt addon loaded with npm install scripts disabled and instantiated the S3 operator. The `.node` file is 25,422,336 bytes with SHA-256 `b9012a5afd0fadad1582faa34f92635aad5768d62eddeb8622452ec58bce55e5`. Windows ARM64 has a published package at the same version. Native execution was exercised on x64. |
| DuckDB | `@duckdb/node-api`, `@duckdb/node-bindings`, and `@duckdb/node-bindings-win32-x64` all `1.4.5-r.1`. SQL reports `v1.4.5`, `f31be57c18`, `Andium`, platform `windows_amd64`. |
| DuckDB httpfs | Loaded extension version `8f21bb4`, unpacked size 46,204,950 bytes, SHA-256 `2f4247808e48205d769945ccb7d99a65f94482f188c8a1606b030f249cf0558c`. |
| Local provider | RustFS `1.0.7`, `03c8a1733d57a6ffc3095f63f765d396f5d04a3a`, native `x86_64-pc-windows-msvc` |
| Independent client and administration | `@aws-sdk/client-s3` `3.1188.0` for signed S3 requests. MinIO Client `RELEASE.2025-08-13T08-35-41Z` (`7394ce0dd2a80935aded936b09fa12cbb3cb8096`) provisions the local fixture. |

The OpenDAL npm packages declare Apache-2.0 and include `LICENSE`, `NOTICE`, and `LICENSE-MPL-2.0.txt` in both the JS and native packages. Retain those notices and review bundled native dependencies if P5-04 ships the binary. DuckDB Neo and httpfs carry MIT terms. RustFS and the AWS SDK declare Apache-2.0. `mc` is AGPL-3.0 and is used only as a separately downloaded fixture tool. [OpenDAL JS package](https://registry.npmjs.org/opendal/0.50.0) · [OpenDAL Windows x64 package](https://registry.npmjs.org/@opendal/lib-win32-x64-msvc/0.50.0) · [OpenDAL Windows ARM64 package](https://registry.npmjs.org/@opendal/lib-win32-arm64-msvc/0.50.0) · [Neo package](https://registry.npmjs.org/@duckdb/node-api/1.4.5-r.1) · [Repo pin](../../packages/compute/package.json) · [httpfs license](https://github.com/duckdb/duckdb-httpfs/blob/8f21bb4c79bd35733f1d6cb537c9f40611bc00fe/LICENSE) · [RustFS license](https://github.com/rustfs/rustfs/blob/1.0.7/LICENSE) · [AWS SDK package](https://registry.npmjs.org/@aws-sdk/client-s3/3.1188.0) · [MinIO Client license](https://github.com/minio/mc/blob/RELEASE.2025-08-13T08-35-41Z/LICENSE)

## Protocol checks

| Check | Observed behavior |
| --- | --- |
| Private access | Signed OpenDAL write and read succeeded, as did independent AWS SDK ListObjectsV2 for `proof/`. Anonymous GET, HEAD with a wrong signature, and a signed PUT outside `proof/` returned HTTP 403. |
| Range | OpenDAL `read` with `offset`, `size`, and exact `ifMatch` returned 4,097 bytes at offset `8388471` across an 8 MiB part boundary, and 513 bytes at offset `67108351` to EOF. Both matched bytes read from the source file and the AWS SDK range responses, which returned HTTP 206 with the exact `Content-Range`. A stale ETag was rejected. |
| Conditional single PUT | `ifNotExists` accepted one of two concurrent creates. The other attempt and a later duplicate failed with `ConditionNotMatch`. The original ETag permitted replacement once. Reusing it failed, and a signed SDK GET confirmed the replacement body. |
| Conditional multipart | `ifNotExists` accepted creation, and `ifMatch` with the current ETag accepted a multipart replacement. Duplicate create-only and stale ETag multipart writes failed and the SDK verified the visible object byte-for-byte. An explicit `abort()` in the failure path left zero outstanding uploads for the key. |
| Capabilities | `writeCanMulti`, `writeWithIfNotExists`, `writeWithIfMatch`, `readWithIfMatch`, `readWithSuffix`, `copy`, `copyWithIfNotExists`, `list`, and `delete` were advertised. `writeWithIfNoneMatch` and `rename` were false. The native S3 minimum part size reported 5,242,880 bytes. Only the operations in the observed checks were exercised. |

The fixture measured one 8 MiB part visible to S3 after three 8 MiB `writer.write()` calls before close. An explicit OpenDAL `writer.abort()` removed the listed upload, and HEAD for its key returned 404. Killing the Windows Node writer at the same checkpoint left the upload ID and part in S3 while HEAD still returned 404. A create-only retry at the same key uploaded from byte zero and published the full 64 MiB file, verified by the SDK. The abandoned upload still existed. The SDK called `AbortMultipartUpload` for that exact ID, confirmed the multipart listing was empty, and verified that the retry's object bytes were still intact. The proof verifies that the bucket prefix contains zero visible objects and zero listed multipart uploads after its final cleanup. [Proof assertions](../../examples/s3-proof/proof.mjs) · [OpenDAL Writer source](https://github.com/apache/opendal/blob/5680570a88347660c075d9d190c880e78adab4b4/bindings/nodejs/src/lib.rs#L1687) · [S3 AbortMultipartUpload](https://docs.aws.amazon.com/AmazonS3/latest/API/API_AbortMultipartUpload.html)

## Streaming and process memory

The binary inputs are deterministic AES-256-CTR output over zeros with the proof's fixed key and IV. Each write reads a local file with a 1 MiB Node stream high-water mark into an OpenDAL writer with 8 MiB parts and concurrency 1. Each read uses an OpenDAL reader with explicit 8 MiB ranges, concurrency 1, prefetch 0, and a byte-counted 1 MiB high-water mark on the Node-to-Web stream bridge. The hash consumes each chunk without holding the object in memory. After the five repetitions for each size, an independent AWS SDK GET streams the object and compares every chunk to the matching local bytes, then compares length and SHA-256. [Transfer code](../../examples/s3-proof/transfer.mjs) · [Independent comparison](../../examples/s3-proof/proof.mjs)

| Source | Exact bytes | SHA-256 of source and independent GET |
| --- | ---: | --- |
| 64 MiB binary | 67,108,864 | `13100414de40942ff666520785a603126abc3830b02a50ec35ab2421ac591d1f` |
| 1 GiB binary | 1,073,741,824 | `41738a1b485c79eb19de0553bcb5284554d4d5ed9c13c4f65113e54be35a4ec8` |
| DuckDB Parquet | 55,217,779 | `1fa0f14e3335c6352f9622624ab3e8a5d29800e038e0b77175b667f0482f22dd` |

RSS is for the dedicated Windows Node process per operation, which imports only OpenDAL and Node built-ins. Baseline is `process.memoryUsage.rss()` after operator construction. Sampled peak includes baseline, periodic 20 ms samples and a final sample. OS peak is `process.resourceUsage().maxRSS` converted from KiB to bytes and includes native allocations and process startup. Each write time includes a final S3 stat, and each read time includes hashing. The independent SDK checks, RustFS process, DuckDB query, and OS file cache are outside the measurements. Writes and reads alternate on the same key, with a fresh client process and no attempt to evict server or filesystem caches. These are loopback fixture observations for two sizes and one transfer at a time. [Node RSS](https://nodejs.org/docs/latest-v24.x/api/process.html#processmemoryusagerss) · [Node resource usage](https://nodejs.org/docs/latest-v24.x/api/process.html#processresourceusage)

| Input | Run | Operation | ms | Baseline RSS B | Sampled peak B | OS peak B |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| 64 MiB | 1 | write | 677 | 71221248 | 162025472 | 162025472 |
| 64 MiB | 1 | read | 255 | 71114752 | 144310272 | 152178688 |
| 64 MiB | 2 | write | 619 | 71323648 | 162430976 | 164433920 |
| 64 MiB | 2 | read | 248 | 71065600 | 144199680 | 152469504 |
| 64 MiB | 3 | write | 551 | 71012352 | 161787904 | 163540992 |
| 64 MiB | 3 | read | 268 | 71077888 | 144826368 | 152195072 |
| 64 MiB | 4 | write | 557 | 71151616 | 162152448 | 163770368 |
| 64 MiB | 4 | read | 243 | 71053312 | 144297984 | 152244224 |
| 64 MiB | 5 | write | 611 | 71241728 | 162107392 | 164335616 |
| 64 MiB | 5 | read | 303 | 70983680 | 144449536 | 152702976 |
| 1 GiB | 1 | write | 9280 | 71168000 | 174612480 | 174858240 |
| 1 GiB | 1 | read | 4088 | 71094272 | 162652160 | 165117952 |
| 1 GiB | 2 | write | 9066 | 71389184 | 173596672 | 173711360 |
| 1 GiB | 2 | read | 4217 | 71098368 | 165785600 | 165793792 |
| 1 GiB | 3 | write | 10431 | 71151616 | 178434048 | 178434048 |
| 1 GiB | 3 | read | 4187 | 71200768 | 162885632 | 164597760 |
| 1 GiB | 4 | write | 11305 | 71147520 | 178921472 | 178921472 |
| 1 GiB | 4 | read | 4262 | 71225344 | 163844096 | 165093376 |
| 1 GiB | 5 | write | 11427 | 71208960 | 178798592 | 178798592 |
| 1 GiB | 5 | read | 4686 | 71172096 | 159166464 | 167874560 |

Going from 64 MiB to 1 GiB increased the highest OS peak from 156.8 to 170.6 MiB for writes and from 145.6 to 160.1 MiB for reads. The highest baseline-to-peak increase at 1 GiB was 102.8 MiB for writes and 92.2 MiB for reads. Higher concurrency, native allocator behavior across many operations in one process, in-flight socket failure, and WAN throughput need separate measurements. The interruption check induces a process kill after a part reaches the server.

## Native Parquet query

The proof uses Neo to create a 200,000-row uncompressed Parquet with 16,384-row groups, `id`, `amount = 3 × id + 7`, and a padding column. OpenDAL uploads it and the SDK verifies it. The parent deletes the local Parquet, then starts a query child that imports only Neo and Node built-ins. The child checks the unpacked httpfs SHA-256 and loads it explicitly with signature enforcement and extension autoload and autoinstall disabled. It creates a temporary S3 secret scoped to the fixture prefix, with the loopback server endpoint, path style, and `USE_SSL false`. The object URI goes straight to `read_parquet`. No JS storage client or HTTP proxy participates in this query. The query runs in its own process because Windows holds the loaded extension file open until that process exits. [Fixture and query SQL](../../examples/s3-proof/parquet.mjs) · [DuckDB S3 API and credentials](https://duckdb.org/docs/lts/core_extensions/httpfs/s3api) · [DuckDB extension installation](https://duckdb.org/docs/lts/extensions/installing_extensions)

```sql
SELECT count(amount), sum(amount)
FROM read_parquet('s3://<fixture-bucket>/proof/source.parquet')
WHERE id BETWEEN 130001 AND 132000;
```

The result was `(2000, 786017000)`, equal to the local query and the arithmetic series for that range. The proof establishes a direct native read. It did not measure the number of HTTP requests or transferred bytes for DuckDB.

## Proposed P5-04 seam

- Keep provider operations behind §8.1's `ObjectStore` in `packages/storage`. The S3 implementation resolves known endpoints and prefixes through a credential reference, adapts OpenDAL readers and writers to Web streams, takes bounded range lengths, and reports provider size and ETag or version metadata. Start with serial bounded chunks and expose observed capabilities so callers can request `ifNotExists` or `ifMatch` only where validated. Treat provider ETags as concurrency tokens and record SHA-256 separately for file identity. [Storage design §8](../data-governor.md#8-storagecompute-与提交语义) · [OpenDAL conditional operations](https://opendal.apache.org/docs/specifications/conditional-operations/)
- Use immutable object keys for managed candidate output. Complete, stat, and fingerprint the object before Catalog publication. The Catalog transaction advances the visible dataset version under the existing approval and concurrency rules. Local storage uses a hard link for publication. S3 has multipart completion and conditional creation, while OpenDAL's S3 `rename` capability is false. After interruption, reconcile a completed object by key and fingerprint. For incomplete uploads, abort on cooperative cancellation and arrange narrowly scoped upload-ID cleanup or a provider lifecycle rule. The Node `Writer` exposes `abort()` for its live session. This proof used the AWS API to find and abort an upload whose writer process was gone. [Current local storage](../../packages/storage/src/index.ts) · [Commit approval ADR](../adr/0004-separate-run-execution-and-version-approval.md) · [S3 incomplete upload lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html)
- Pass a pinned object reference to Compute and configure the approved native `httpfs` extension in a trusted connection with a temporary scoped read secret. A mutable external key needs a version pin or an import into managed immutable storage before it can serve as a reproducible dataset version. Keep signed connection state within the backend. [Compute design §8.2](../data-governor.md#82-compute) · [DuckDB S3 API](https://duckdb.org/docs/lts/core_extensions/httpfs/s3api)

The verified endpoint was the disposable native RustFS instance on Windows loopback. A hosted provider check requires an explicitly designated endpoint, a disposable bucket or permitted test prefix, and scoped credentials. It would exercise the provider's TLS and addressing style, real IAM or session-token behavior, conditional multipart semantics, recovery and cleanup controls, native DuckDB access, and network measurements independently of these loopback results.
