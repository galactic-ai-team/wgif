# WGIF v0.1 — file format specification

**Single normative v0.1 contract:** WGIF manifest version `"0.1"`. This
specification, the five versioned JSON Schemas, and the format validator define
v0.1 conformance. `docs/SPEC-v0.1-draft.md` and
`docs/SPEC-5.5-models-proposal.md` are superseded historical pointers.
Phase One's merge does not by itself authorize a `v0.1.0` tag or package bump;
those remain subject to the explicit owner release gate.

**Conformance language.** MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY express
requirements for conforming v0.1 implementations. The five JSON Schemas in
`packages/format/schema/` define permitted JSON shapes. The additional
cross-field, archive, and integrity requirements below are implemented by
`packages/format/src/{zipSafety,validate,container,signing}.ts`. A successful
schema check alone is not sufficient to establish a valid WGIF archive.

## 1. Identity, versions, and compatibility

- The extension is `.wgif`; the provisional, unregistered media type is
  `application/vnd.wgif+zip`. The container is ZIP, **not** a GIF/ZIP polyglot
  and not a browser-native GIF. A preview image is an archive member.
- `manifest.json` MUST contain `"wgif": "0.1"` for a v0.1-authored world.
  This is MAJOR.MINOR, distinct from software/package release `0.1.0`.
  A reader MUST reject an unknown major version. The current v0.1 reader
  warns on a higher minor version; a player MAY decline interactive playback
  if it cannot establish compatible behavior. No automatic v0.2 migration is
  specified.
- The only list of mandatory player features is manifest `requires[]`.
  It MAY be absent (equivalent to an empty list). An unsupported requirement
  MUST prevent interactive playback, with a named diagnostic and preferably
  a safe preview. An unknown capability is a **validation warning**, not an
  archive-integrity error. Implementations MUST advertise only capabilities
  they actually support; a model payload cannot add executable capabilities.

## 2. ZIP envelope and limits

The first bytes MUST be ZIP local-file-header magic `PK\x03\x04`; the first
local entry, at byte offset zero, MUST be `manifest.json` and MUST be STORED
(ZIP method 0). Other entries MAY use STORED (0) or DEFLATE (8). Writers SHOULD
place other entries in lexicographic path order and use a fixed DOS timestamp
(2000-01-01 00:00) to enable reproducible archives.

Readers MUST preflight ZIP structure before inflation and MUST reject encrypted
entries, unsupported compression methods, split/multidisk archives, ZIP64,
data descriptors, symlinks, directory entries, duplicate names, overlapping
local records, prepended/trailing unindexed data, and central/local header
inconsistencies. ZIP entry paths are case-sensitive UTF-8 relative POSIX
paths. Paths MUST NOT be empty, longer than 512 characters, absolute, drive-
prefixed, contain `\\` or ASCII control characters, or contain empty, `.`,
`..`, or `__proto__` path segments. `manifest.json` MUST appear exactly once
and MUST NOT appear in its own `files[]` list.

| Reader safety ceiling | v0.1 value |
| --- | ---: |
| ZIP entries (including `manifest.json`) | 256 |
| Uncompressed bytes per entry | 16 MiB (16,777,216) |
| Combined uncompressed ZIP bytes | 64 MiB (67,108,864) |
| Uncompressed `manifest.json` | 1 MiB (1,048,576) |
| Each referenced declarative JSON payload | 1 MiB (1,048,576) |

Readers MUST enforce these limits **both before inflation**, using ZIP
central-directory sizes, **and as actual bytes are produced during inflation**.
A lying uncompressed-size field MUST NOT permit output past the entry or
aggregate budget; readers MUST reject decoded sizes inconsistent with the
ZIP's declared sizes. A reader MUST NOT rely on advertised sizes alone.

A reader MAY impose tighter device limits. These are **safety ceilings**, not
size targets: authors SHOULD follow `docs/BUDGETS.md` for the smaller Phase 1
optimization budgets (notably the approximately 1 MiB world target).

## 3. Manifest and files

`manifest.json` MUST be UTF-8 JSON conforming to
`packages/format/schema/manifest.v0.1.schema.json` (JSON Schema draft-07).
Top-level properties not named by that schema MUST be rejected; experimental
metadata belongs under `extensions` with keys matching `x-[a-z0-9-]+`.
Authors SHOULD preserve unknown namespaced extension values on export.

| Field | Requirement |
| --- | --- |
| `wgif` | REQUIRED MAJOR.MINOR string; exactly `"0.1"` for v0.1 writers |
| `id` | REQUIRED stable ID, 3–128 characters matching `[A-Za-z0-9][A-Za-z0-9._:-]{2,127}` |
| `title`, `creator`, `created` | REQUIRED; nonempty title (max 200), creator object with nonempty `name` (max 200), UTC timestamp |
| `mode` | REQUIRED: `locked`, `editable`, or `layered` |
| `entry` | REQUIRED: `scene` and `preview` archive paths; optional `interactions` and `state` paths |
| `files` | REQUIRED nonempty array of `{path, sha256, size}`; optional `mediaType`, `role` |
| `description`, `license`, `modified` | OPTIONAL, with schema lengths and timestamp pattern |
| `spawn`, `units` | OPTIONAL: `spawn.position` as three numbers and optional `lookAt`; `units` if present MUST be `meters` (+Y up) |
| `requires` | OPTIONAL array of unique case-sensitive capability identifiers |
| `models`, `layers` | OPTIONAL model descriptors and ordered layer descriptors (see §§6–7) |
| `provenance`, `signature`, `extensions`, `$schema` | OPTIONAL, schema-constrained metadata |

Timestamps MUST use the schema's UTC ISO-8601 form
`YYYY-MM-DDTHH:MM:SS[.fraction]Z`. `entry.scene` MUST name a `.glb`; `entry.preview`
MUST name a `.gif`, `.png`, `.jpg`, `.jpeg`, or `.webp`. Optional
`entry.interactions` and `entry.state` MUST name `.json` files. Every path in
`entry`, `models[]`, and `layers[]` MUST be declared and present in the ZIP.

`files[]` MUST enumerate **every** archive payload entry except `manifest.json`
exactly once, with no extra or missing entries. `sha256` MUST be 64 lowercase
hex characters encoding SHA-256 of the **uncompressed** payload bytes; `size`
MUST be their uncompressed byte length. The validator MUST reject mismatched
hashes, sizes, unsafe paths, absent references, and undeclared payloads.
`role`, when provided, MUST be one of `scene`, `preview`, `interactions`,
`state`, `model`, `asset`, `layer`, or `other`. Content hashes, not ZIP CRCs,
establish payload integrity.

## 4. Scene, preview, and embedded assets

The primary scene MUST be a self-contained glTF 2.0 binary `.glb`. It MUST NOT
reference external HTTP, network, or filesystem assets. A GLB MAY use embedded
`data:` URIs; authors SHOULD put referenced resources inside the GLB or the
WGIF archive. A conforming player MUST NOT fetch resources or execute content
supplied by a world to satisfy scene, model, interaction, or asset references.
The v0.1 extension allowlist is:

| glTF extension | Required WGIF capability when listed in `extensionsUsed` |
| --- | --- |
| `KHR_mesh_quantization` | `gltf.khr-mesh-quantization` |
| `KHR_texture_basisu` | `gltf.khr-texture-basisu` |
| `EXT_meshopt_compression` | `gltf.ext-meshopt-compression` |

A GLB MUST NOT declare glTF extensions outside this list. Its
`extensionsRequired` entries MUST also occur in `extensionsUsed`; every
listed `extensionsUsed` extension MUST have the corresponding capability in
`manifest.requires[]`. The release gate strictly parses the GLB JSON chunk;
full glTF geometry/rendering validation remains a player responsibility.
Node `extras.wgif` MAY carry data-only hints for built-in colliders or
interactions but MUST NOT contain executable behavior.

`entry.preview` MUST resolve to an embedded image. Authors SHOULD keep its
longest dimension at most 512 pixels and its size at most 256 KiB. Auxiliary
textures, audio, and other opaque **data** MAY be packaged under `assets/`;
they MUST be declared, hashed and bounded like all other payloads. No v0.1
`assets[]` manifest property exists. An asset path is not permission to fetch
it from the network or run it as code. Payload filenames ending in `.js`,
`.cjs`, `.mjs`, `.wasm`, `.htm`, `.html`, `.sh`, `.exe`, `.dll`, `.bat`, or
`.ps1` MUST be rejected by the v0.1 validator; readers MUST NOT execute
arbitrary bundled code regardless of extension.

## 5. Declarative interaction and initial-state payloads

When present, `entry.interactions` names `interactions.json` (or another
`.json` path). The payload MUST be valid UTF-8 JSON, at most 1 MiB, conforming
to `schema/interactions.v0.1.schema.json`. It MAY contain:

- `camera`: optional `spawn` / `lookAt` 3-vectors, positive
  `firstPersonHeight` (at most 100), and `bounds` with `min`/`max` 3-vectors.
- `objects`: at most 10,000 entries, each requiring `id`, `node`, and `kind`
  (`grabbable`, `trigger`, `static`, or `dynamic`); optional spawn, primitive
  shape (`sphere`, `box`, `cylinder`), bounded physics, and declarative `on`
  events (`enterFromAbove`, `enter`, `grab`; events `score`, `reset`, `activate`).
- `colliders.static`: a unique list of named nodes; optional `minigames`
  (at most 100) with the built-in `basketball-shooting` type, `ball`, `targets`,
  and `rules` (`durationSec`, `pointsPerBasket`, optional `threePointRadius`).
- `interactions`: an optional array of at most 10,000 declarative objects;
  the schema allows this compatibility field but does not define an arbitrary
  executable behavior language for it.

When present, `entry.state` names `game-state.json` (or another `.json`
path). It MUST be valid UTF-8 JSON, at most 1 MiB, conforming to
`schema/game-state.v0.1.schema.json`. It MAY contain a nonnegative integer
`score`, up to 100 `minigames` by ID (each holding nonnegative `highScore`,
`plays`, or `score`), and up to 10,000 `objects` by ID (each with optional
position/scale 3-vectors, rotation 4-vector, and `enabled` boolean).
This is initial **data**, not an authorization for arbitrary code execution.

Both payloads, and each layer JSON (§7), SHOULD contain `"version": "0.1"`.
The current v0.1 validator accepts omitted `version` or legacy
`"0.1-draft"` **with a warning**, not an error. If supplied, version MUST be
one of those two values. Player support for interaction, physics, minigame,
and state semantics remains capability-gated: schema-valid data alone does
not imply the proof player implements every feature.

## 6. `models/`: packaged inference data

`manifest.models[]` MAY list at most 64 model descriptors, each with a
unique `id`, a safe `models/` path, and runtime `rules` or `onnx`. A descriptor
MAY include `purpose`, semver-like `version`, named `inputs`/`outputs`,
`tickHz` (1–60, default 10), `deterministic`, unsigned 32-bit `seed`,
`sizeBytesMax`, `license`, and `fallback`. The standalone
`schema/model-descriptor.v0.1.schema.json` mirrors the copy embedded in the
manifest schema. IDs MUST match `[a-z][a-z0-9_-]{0,63}`; duplicate model
IDs and duplicate model paths MUST be rejected. `rules` paths MUST end in
`.json`; `onnx` paths MUST end in `.onnx`. Only descriptors in
`manifest.models[]` are discoverable model candidates. Other safely declared
files under `models/` remain inert payloads and MUST NOT be auto-executed.

Each rules file MUST be valid UTF-8 JSON; its descriptor MUST declare
`deterministic: true` and a `seed`. A player supporting rules MUST reject
unknown or nondeterministic rules at **model load**. An ONNX descriptor MUST
provide nonempty `inputs` and `outputs`; each tensor MUST name its `shape`
and `dtype` (`float32`, `int32`, `int64`, or `bool`). Tensor shapes MUST start
with batch dimension 1, use at most four positive dimensions and contain at
most 65,536 elements. Named-field (non-tensor) rules descriptors MAY omit
`inputs` and `outputs`. Duplicate field names and invalid numeric ranges
MUST be rejected. `tickHz` is a maximum update rate, not a real-time guarantee;
players MUST NOT step a model faster than its declared rate. Before inference,
a player MUST validate that an ONNX model's supported graph and tensor
signature agree with its descriptor.

Each unpacked model MUST remain at or under 1 MiB (1,048,576 bytes). When
`sizeBytesMax` is absent, the enforced caps are 65,536 bytes for rules and
51,200 bytes for ONNX. A provided `sizeBytesMax` MAY raise that default but
MUST NOT exceed 1 MiB; the actual file MUST fit its effective cap.

Only an ONNX descriptor MAY declare `fallback`, and it MUST reference a
**different**, same-`purpose` rules model in `models[]`; self-fallback,
missing targets, ONNX-to-ONNX fallbacks, and fallback chains are forbidden.
Models of the same `purpose` SHOULD be tried in manifest order unless the
user explicitly selects a local runtime preference. A fallback MUST select
the exact model identified by `fallback`, not an arbitrary same-purpose model.
Fallback occurs only after archive validation succeeds; missing archive files,
hash mismatches and schema errors MUST reject the archive, not trigger fallback.
If rules behavior is required
for complete playback, `requires[]` MUST contain `runtime.rules`. An optional
ONNX alternative with usable rules fallback SHOULD NOT require
`runtime.onnx`; only a world that essentially needs a general ONNX runtime
without a usable fallback MUST require `runtime.onnx`.

Models are **data**, not software shipped by the archive. Runtimes MUST be
player-supplied and operate locally. The proof player's restricted JavaScript
MLP reader supports one known ONNX-shaped network; it does **not** advertise
or implement the general `runtime.onnx` capability and uses no runtime WASM.
Implementations MUST NOT evaluate scripts, imported custom operators, or
externally fetched runtime code from an archive.

## 7. Layers, modes, and portable edit/export

`mode` is a creator-declared policy, not DRM. In `locked` mode a compliant
player MUST NOT export edited content as the original signed world. In
`editable` mode tools MAY modify payloads and export a new `.wgif` but MUST
recompute file hashes and MUST NOT preserve a signature over changed signed
content. In `layered` mode tools MAY append overlay entries while preserving
a valid base signature, but MUST NOT change signed base content under that
signature. Any `layers[]` in the manifest requires `mode: "layered"`.

`layers[]` is an ordered list of `{id, path, author, created?}`. Each layer
path MUST be unique, below `layers/`, end with `.json`, and have a matching
`files[]` entry with `role: "layer"`; every layer-role file MUST be referenced
from `layers[]`. Each layer file MUST be valid UTF-8 JSON, at most 1 MiB, and
conform to `schema/layer.v0.1.schema.json`: optional bounded `add` (primitive
`box`/`sphere`/`cylinder`, ID, position and optional size/color), `move`
(ID and position, optional rotation/scale), and unique `remove` IDs. No
remote imports or executable actions are specified.

When exporting edits, a writer SHOULD update `modified` and append a
`provenance.history[]` record with `action` and UTC `at`, optionally `by` and
`note`. `provenance.parent`, when present, MUST be an object containing both
`id` and a lowercase-hex, 64-character `signingHash` of the parent signed
view; a string parent is invalid. `provenance.generator` and `params` MAY
identify deterministic generation. An exporter SHOULD reopen and validate
the serialized archive before offering it for transfer to another device.

## 8. Signature and verification

A manifest MAY have an Ed25519 `signature` object with `alg: "ed25519"`, a
64-digit lowercase-hex `publicKey`, and a 128-digit lowercase-hex `value`.
A signing tool computes SHA-256 over RFC 8785-style canonical JSON of the
**signed view** and signs the resulting 32-byte digest. The signed view
excludes `signature`, `layers`, `modified`, `provenance.history`, and file
entries whose `role` is `layer`; other manifest fields and each non-layer
file's `path`, `sha256`, and `size` contribute. Signed base files MUST NOT
change without invalidating or dropping the signature. A changed signed
world SHOULD record its original `{id, signingHash}` as provenance parent.

The validator reports `signature` as `absent`, `valid`, or `invalid`; an
invalid signature currently yields a **warning** rather than changing the
archive's schema/hash `report.ok`. A player MUST NOT present an invalid
signature as a verified origin. Cryptographic validity does **not** identify
or endorse the real-world creator; no PKI is mandated. The reference
`exportEditedWorld()` refuses to return a newly exported archive that fails
post-export validation or has an invalid remaining signature. Overlay layers,
`modified`, and `provenance.history` are excluded from the creator signature;
players MUST NOT present their authors or timestamps as cryptographically
verified. Unsigned locked worlds MAY open, but MUST be labeled unverified
when displaying origin status.

## 9. Conformance and release boundary

Readers MUST enforce §§2–8 with full archive and payload validation; merely
parsing `manifest.json` does not establish portability. Writers SHOULD run
`wgif validate` and `wgif inspect` on the produced bytes and test reopen on
another compatible player/device. A web player intended to meet the Phase 1
offline criterion MUST work after installation or through a documented
local equivalent with networking disconnected; a remotely hosted page that
cannot start offline does not meet that criterion. Direct `file://` execution
is NOT required: an installed offline-capable PWA or local application suffices.

This document specifies the **v0.1 data contract**, not confirmation of
full player feature support or release authorization. `docs/FREEZE-v0.1.md`
remains fail-closed until owner ratification, capability, offline/browser,
security, reproducibility, version/lock, and release-evidence gates are
independently completed. Do not change package versions or publish `v0.1.0`
merely because this specification file exists.

## 10. Save state / WGIF Memory (DRAFT — not yet ratified)

A `.wgif` world is immutable once signed: the file never changes. What
evolves is the player's *copy* of it. A save is a separate, validated
delta that a player keeps beside the world — object positions, scores,
NPC memory and learned state, player progress — and applies at runtime
when the world is reopened. Each person's copy evolves differently; the
original file stays byte-identical.

A save is a JSON document with `format: "wgif-save"` and a `version`
(currently `1`). It records:

- `world`: the world it belongs to — `hash` (the base-world hash, below),
  `id` (the world's manifest `id`, a human-readable check), and `layers`
  (the layers present when the save was made, each an `id` plus the
  SHA-256 of that layer file's bytes).
- `state`: the delta, in namespaced sections — `objects` (positions of
  named objects, each an `id` plus a `[x, y, z]` triple), `scores` (named
  counters), `npc` (per-purpose NPC memory, each a serialized memory
  object), and `player` (progress counters). A section MAY be absent.
  In v1 the `objects` section is refused outright (see below): object
  positions are not applied on restore yet, so accepting them would
  pretend they are saved when they are not.
- `updated`: an ISO-8601 timestamp of the last write (for display only;
  it is never trusted for ordering or validation).

A **slot is one save**. A world MAY have several slots (the reference
player offers three); a slot is not a named section inside a save.
Slots are keyed to the world hash, so each slot belongs to one world.

**Binding (base world only).** A save binds to the **base world**, not
to the file as a whole: `world.hash` is the SHA-256 of the canonical
base view — the RFC 8785-style canonical JSON of the signed view
defined in §8, which excludes `signature`, `layers`, `modified`,
`provenance.history`, and file entries whose `role` is `layer`, and
includes the other manifest fields plus each non-layer file's `path`,
`sha256`, and `size`. For a signed world this is the digest the
signature covers; for an unsigned world the player computes it the
same way, so the hash exists for any world. A player MUST recompute it
on open and compare it with the save's `world.hash`. If they differ,
the save MUST NOT be applied — the base world changed, and the save
belongs to a different copy. The player MAY keep the save (keyed to
its old hash) but MUST NOT apply it to the new world, and MUST tell
the player the save does not match this copy. A save whose `world.id`
does not match the opened world's manifest `id` MUST also be refused.

Layers are excluded from the binding on purpose: a layer change must
not erase the player's progress. On open, the player MUST compare the
world's current layers with the save's `world.layers`; if they differ
(a layer added, removed, or changed), the player MUST warn the player
that the layers changed since the save, and still applies the save to
the base world. Precedence is fixed: layers apply first (as part of
opening the world), then the save applies on top — the save's recorded
positions win for the objects it names, because the player's evolved
copy is the point of the save.

**Caps (both measures).** Every cap below is enforced on **both** the
raw JSON and the parsed shape: the UTF-8 byte length of the JSON text
as stored or transmitted MUST fit the byte cap, AND the top-level key
count of the parsed object MUST be at most 32 (the schema defines 5
keys for a save and 6 for the rebounder memory; 32 leaves room for
future fields without allowing a key-spam document). A save slot MUST
be at most 64 KiB (65,536 bytes) of JSON, and all slots for one world
MUST total at most 256 KiB. An NPC memory entry MUST be at most 1 KiB
(1,024 bytes) — the reference rebounder memory (§10.1) is under 512
bytes, so 1 KiB is twice its size, and the cap applies to every NPC
memory entry, not only the rebounder's. The cap is enforced on the
entry's raw JSON byte length by the save validator (and by each memory
type's own parser, which bounds its entries well below it). A future
memory type that cannot fit in 1 KiB MUST declare its own cap in its
spec section, with the reason. A player MUST refuse a save that exceeds
any cap. The `objects` section is refused in v1 in full (not just when
it names an undeclared object): object positions are not applied on
restore yet, so a v1 player MUST refuse any save carrying an `objects`
section, and MUST NOT apply part of it. When object restore is built,
the refusal is lifted and the check becomes the membership one — a
player MUST refuse a save whose `objects` section names an object the
world's manifest does not declare.

**What is and is not allowed.** A save contains **data only**. It MAY
record positions, scores, NPC memory and progress counters. It MUST NOT
contain code, scripts, URLs, model files, new objects, new interactions,
or anything that changes the world's manifest, its signature, or its
files. It MUST NOT declare or replace a `models/` entry, a scene, a
preview, or an interaction. A save that tries to do any of that MUST be
rejected as a whole, not partially applied. Saves never execute code;
a player MUST NOT evaluate, import, or fetch anything a save names.

**Validation (atomic, fail-closed).** A save is applied **atomically**:
either the whole save validates and applies, or none of it does. If
any section fails validation, the entire save is rejected and the world
opens fresh; a player MUST NOT apply part of a save. A player MUST
validate a save against its schema before applying it, and MUST reject
a save with a `version` it does not understand (fail-closed: the world
opens fresh, the save is kept untouched). A player SHOULD migrate an
older version forward when a documented migration exists; otherwise it
MUST discard it (keeping the file, not applying it). A malformed save —
bad JSON, the wrong shape, a non-finite number, a negative counter —
MUST be discarded and the world opened fresh. The player MUST NOT
crash or half-apply a bad save.

**Storage.** Saves live in local save slots keyed to the world hash
(IndexedDB in the reference player). The storage layer, its quota and
eviction behaviour, and its adversarial tests are a separate concern
(Dee's lane); this section defines only the format, the binding, and
the caps the storage layer enforces.

**Export and import.** A save slot MAY be exported as a standalone
`.wgif-save` file (the same JSON document) so a player can share their
evolved copy. The export filename MUST carry the world's title and the
save date: `<Title>-<YYYY-MM-DD>.wgif-save`, where `Title` is the
world's title with spaces and other non-alphanumeric characters
replaced by hyphens, and the date is the save's `updated` date — for
example, `The-Court-2026-11-28.wgif-save`. Import MUST validate the
document exactly as a local save is validated, including the hash
binding: an imported save that matches no world the player has is
stored as an orphan until its world is opened, and is never applied to
a different world.

### 10.1 Reference NPC memory: the court rebounder

The first memory type is the court rebounder's (`packages/ai`,
`src/memory.ts`). It records player stats — `makes`, `misses`, a
make rate — and two fixed 4×4 heatmaps over the court's playable
bounds: where the player shoots from (`shotHeat`, whose hottest cell is
their favourite spot) and where missed shots land (`missHeat`). From
the miss heatmap it derives a learned home: the declared home blended
toward the centroid of where misses land, the blend growing with the
evidence (0 with no misses, 0.5 after 20) and never past halfway, so
the NPC waits closer to where the ball actually ends up without
abandoning its post. Cell counts decay (halved across the grid past a
cap of 255) so old misses fade. The serialized form is compact JSON
(`v`, `seed`, `makes`, `misses`, `miss`, `shot`), under 512 bytes, and
fits the 1 KiB per-entry cap with room to spare.

**"Malformed" means any deviation from the schema, and the parser
rejects it.** `parseMemory` returns null — the NPC starts fresh — for
bad JSON; a non-object document; the wrong `v`; a missing key or an
extra (unknown) key; a value of the wrong type; a `seed` outside the
unsigned 32-bit range; a negative, non-integer, or over-cap count
(`makes` / `misses` must be at most 1,000,000); or a heatmap of the
wrong length, with a non-integer, negative, or over-255 cell. The
parser MUST NOT coerce or normalise: it never converts a string to a
number, fills in a missing field, clamps a value into range, or drops
an unknown key — any deviation is a rejection. The parser bounds the
entry well under the 1 KiB cap (a serialized rebounder memory is under
512 bytes, and the largest schema-valid one is ~180 bytes); the save
validator also checks the entry's raw JSON byte length against the
1 KiB cap before the parser runs, so the cap is enforced on the entry
itself and not only by the parser. The memory applies to
the NPC whichever runtime drives it (rules or the ONNX clone): it
biases where the NPC waits, not how the model thinks. A future memory
type MUST follow the same rules — fixed-size, bounded, deterministic,
validated on load (rejecting on any deviation, never coercing), and
small enough for the 1 KiB cap.

### 10.2 The Player Memory API (any world)

The save format above is world-agnostic: any world can use it through
the same four operations, which the reference player exposes as its
Player Memory API (`apps/player/src/memory.ts`):

- **restore** — validate a save document (envelope, binding, caps,
  every section) and apply it atomically, or reject it whole. Restoring
  is the only way state enters a world from a save; a world MUST NOT
  read a save's fields directly.
- **record** — add one event to the in-memory state (a shot, a score,
  a move). Recording never writes a file; it marks the state dirty.
- **snapshot** — serialize the current in-memory state into a §10 save
  document (plain JSON). A snapshot is what gets stored, exported, and
  shared.
- **reset** — forget the memory, scores and player progress for this
  world (the "Reset progress" button), and delete the slot.

**Which fields a world declares.** A world declares what it remembers
by the sections it writes, and each section is keyed to something the
world already declares:

- `npc` — one entry per NPC purpose the world's `models/` declares
  (`rebounder` for the court; a future drone or guide would declare
  its own purpose and its own memory type, with its own spec section
  and its own 1 KiB cap). The entry is that memory type's serialized
  form, validated by that type's own parser.
- `scores` — named counters, keyed by minigame id
  (`<minigame-id>.highScore`, `<minigame-id>.plays`): the minigame the
  world's `interactions.json` declares.
- `objects` — positions of named objects, each an `id` the world's
  manifest declares plus a `[x, y, z]` triple. A save MUST NOT name an
  object the manifest does not declare.
- `player` — progress counters under names the game itself defines
  (`makes`, `attempts` for the Shootout).

A world that declares none of these has no memory to save; the API
simply does nothing for it. The memory layer never invents a field: if
a world does not declare it, it is not in the save.

**Built today vs planned.** This section is a draft, and the parts of
it are at different stages — the list below is the honest state of it:

- **Built:** the §10 save format, the base-world binding, the caps,
  and atomic fail-closed validation; the court rebounder memory
  (§10.1); scores and player progress applied on restore; the learned
  home wired into the rebounder at world open; the in-memory SaveStore
  (the reference player uses one slot, `slot-1`); export and import of
  a save as a `.wgif-save` file (byte cap checked before parsing,
  envelope checked, nothing written on reject); the IndexedDB SaveStore
  (Dee's lane — keyed `${worldHash}/${slot}`, the 256 KiB per-world cap
  enforced inside the readwrite transaction, an in-memory fallback when
  IndexedDB is missing or blocked; the reference player now persists
  through it, so the rebounder memory survives a reload).
- **Planned:** object positions applied on restore (the `objects` section is refused outright in v1, and the
  refusal is lifted when object restore is built, with the membership
  check against the world's declared object ids); a multi-slot UI (the
  store supports several slots per world; the player only uses one);
  memory types beyond the rebounder (a city drone and a gallery guide
  both need a new rules behaviour first — `drop` / gaze +
  named-target); orphan imports (an imported save whose world the
  player has never opened is kept until that world is opened, and never
  applied to a different world).
