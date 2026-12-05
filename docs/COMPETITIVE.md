# WGIF vs the incumbents (DRAFT)

A short, honest comparison of WGIF against the three formats a creator is
most likely to reach for instead: Khronos interactive glTF
(`KHR_interactivity`), X3D/VRML, and USDZ. No fake claims: anything WGIF
has not built yet is labelled **planned**, and the places the incumbents
win are stated first.

| | WGIF | KHR_interactivity (glTF) | X3D / VRML | USDZ |
| --- | --- | --- | --- | --- |
| One portable file | yes (`.wgif`, a ZIP) | yes (`.glb`) | yes (XML or binary) | yes (a ZIP of USD) |
| Embedded offline AI / NPCs | yes (rules + tiny ONNX, no runtime WASM) | no | no | no |
| Persistent memory (a world that evolves) | yes (SPEC §10 DRAFT; live in the reference player) | no | no | no |
| Signing + creator permissions | yes (Ed25519, locked / editable modes) | no in-format model | no | no in-format model |
| Plays on a phone | yes (browser PWA, offline) | yes (web viewers) | yes (web viewers) | yes (iOS Quick Look / AR) |
| Ecosystem (Blender, three.js, authoring tools) | one reference player | the industry standard | ISO standard, dated tooling | Apple / ARKit |

## KHR_interactivity (interactive glTF)

**What it does better today.** It is glTF. That is the whole advantage:
Blender exports it, three.js and Babylon.js run it, every 3D tool reads
it, and a creator can open a `.glb` in a dozen viewers without installing
anything WGIF-specific. Its behaviour graph (events, actions, variables)
is a real, ratified Khronos extension, and it covers the interactive
cases WGIF's `interactions.json` covers — click to animate, a switch
that opens a door — with a bigger spec and more examples. If the goal is
"make a 3D object that does something when I click it, and have it work
everywhere", glTF wins today.

**Where WGIF wins.** KHR_interactivity has no NPCs and no memory. A glTF
world cannot carry a rebounder that fetches the ball, learns where your
misses land, and waits there next time — that is WGIF's embedded-AI lane
(see below). It also has no in-format signing or creator permissions: a
`.glb` does not say who made it, whether it may be edited, or whether a
copy is authentic. And it has no image-to-world creator flow: WGIF
turns a photo or GIF into a playable world on the phone itself.

## X3D / VRML

**What it does better today.** It is an ISO standard with a richer scene
model than WGIF's: a full scene graph, sensors (touch, proximity,
visibility), interpolators, and scripting. A world built in X3D can
express more kinds of 3D content than WGIF's deliberately bounded scene
(a photo/GIF-derived world, a handcrafted court, a sample world). If the
goal is "a complex, scripted 3D scene", X3D's ceiling is higher.

**Where WGIF wins.** X3D's web tooling is dated and its viewers are
thin compared with glTF's, so the richer ceiling is harder to reach.
It has no embedded AI, no persistent memory, and no signing or creator
permissions. And its creator flow is "author a scene in a 3D tool";
WGIF's is "take a photo, get a world" — a lower floor for someone who
has never opened Blender.

## USDZ

**What it does better today.** It is Apple's AR format, and on an iPhone
that matters more than any spec: tap a `.usdz` and it opens in Quick
Look, in AR, with no app and no browser. USD (the format inside) has
the richest scene graph of the four, and the ARKit ecosystem around it
is real. If the goal is "show this object in AR on an iPhone", USDZ
wins today, and nothing WGIF does in a browser matches Quick Look's
zero-friction open.

**Where WGIF wins.** USDZ is Apple-first: outside iOS its viewers are
thin, and it is an AR *object* format, not a *world* format — it does
not carry a game, a Shootout, or an NPC. It has no embedded AI, no
persistent memory, and no in-format signing or creator permissions.
WGIF plays in a browser on any phone (Android included), offline, and
carries the world, the game, the NPC and the creator's permissions in
one file.

## Nova's half: the AI / NPC angle

None of the three incumbents ships intelligence inside the file. Their
interactivity is a behaviour graph (glTF), sensors and routes (X3D), or
nothing at all (USDZ): the world reacts when the player acts, and is
inert otherwise. WGIF's embedded AI is a different thing — a small,
offline model that *plays*: the court rebounder chases a loose ball,
picks it up, carries it back and passes it, at 10 Hz, with no network,
no runtime WASM, and a rules twin as fallback if the ONNX clone cannot
run. The models are data, not code (SPEC §6): a rules state machine or
a 6.8 KB MLP, declared in the manifest, validated before inference,
stepped no faster than its declared `tickHz`. That is a capability
none of the three has, and it is built, not planned — it is live in
the player today.

The gap inside WGIF's own AI is honesty, not hype: the models are tiny
and task-specific (a rebounder, not a general agent), the ONNX clone
agrees with the rules model at 88.5% on the agreement grid, and a new
behaviour (a drone that drops an orb, a gallery guide that walks to the
painting you look at) still needs a new behaviour in the runtime — the
rules language has move / hold / pass, not drop or go-to-a-named-target.
The AI wins where the task fits in a state machine; it does not win
where the task needs a general agent.

## Nova's half: the creator-experience angle

WGIF's creator flow is the shortest of the four: take a photo or a GIF
on your phone, and the player builds a 3D world from it (depth model,
mesh, a room or a landscape) that you can walk around in, share as one
file, and open on another device offline. None of the three has an
equivalent "create from image" path — their creator flow starts in a
3D authoring tool. WGIF also tells the creator, up front, what the
world will cost: a size budget (1 MiB per world, per-entry caps) that
the tooling enforces, so a world that fits the budget plays on a phone.
And the creator's permissions travel with the file (locked / editable,
signed), so a shared world says what may be done with it.

The honest limit is that WGIF's creator tools are one reference player,
not an ecosystem. A creator who already works in Blender can export
glTF in one click and publish anywhere; a WGIF creator uses the WGIF
player. That is the gap that matters most (see below).

## The top 3 gaps that matter most

1. **Ecosystem and tooling.** glTF has Blender, three.js, Babylon and
   every 3D tool; USD has Apple's pipeline; X3D has an ISO standard.
   WGIF has one reference player. Until a `.wgif` opens in a tool a
   creator already uses, WGIF is a format you have to adopt, not one
   you already have. This is the gap to close first.
2. **Viewer ubiquity.** USDZ opens in iOS Quick Look (built into every
   iPhone); glTF opens in dozens of viewers. WGIF needs its own player
   (a PWA). The PWA works offline and on any phone, which is real, but
   it is still a destination the user has to reach, not an OS-level
   open. The iOS share/open path (PR #32) narrows this; it does not
   close it.
3. **Scene richness.** glTF, USD and X3D are general 3D scene formats:
   complex geometry, materials, animation, skinning. WGIF's scene is
   deliberately bounded (a photo-derived world, a handcrafted court, a
   sample world) so it fits the 1 MiB budget and plays on a phone.
   That bound is a feature for portability and a limit for
   expressiveness — a creator who needs a full 3D production will hit
   WGIF's ceiling before they hit glTF's or USD's.

## Dee's half: the format and portability angle

**What the incumbents do better today.** All four formats are "one file", but three of the four have been one file for years — `.glb` since 2017, `.x3d` since 2004, `.usdz` since 2018 — and their containers have been read by a dozen independent implementations, not one. If the question is "will this file open in ten years", glTF and USD are safer bets than a v0.1 spec written this year.

**Where WGIF wins, concretely.**

*Validation is structural, not advisory.* A `.wgif` carries a manifest that the validator enforces with ajv `strict: true` — unknown fields are rejected, not ignored. KHR_interactivity glTF has `extensionsRequired` (which behaves like WGIF's `requires[]`), but no schema over the file itself that the format enforces across readers: an unknown extension is opened (behaviour varies by loader), not refused by a spec-level check. USDZ has no manifest at all. X3D has an ISO schema, but the schema is permissive (XML inheritance, `Script` nodes) in ways WGIF's is not.

*The reader is byte-metered.* `checkZipStructure` preflights the central directory (entry count, offsets, methods, paths, duplicates) before any decompression. `readContainer` streams inflate chunk-by-chunk, checking per-entry and total byte caps *before each chunk is retained* — a declared-size header that lies is caught mid-stream, not after. The maximum transient allocation per tick is 16.5 MiB, by construction. None of the three incumbents specifies this: USDZ and X3D readers load the file, glTF readers trust the asset, and all three are vulnerable in principle to a decompression bomb that WGIF's reader bounds.

*Reproducibility is a first-class property.* WGIF's packer fixes the mtime (2000-01-01), sorts entries, and has a reproducibility test that builds each sample world twice and asserts byte equality. The same world repacks to the same bytes. glTF's exporters don't do this — the same scene exported from Blender twice produces different bytes (unstable primitives order, floating-point string formatting). USDZ has no reproducibility story. X3D's XML canonicalisation is theoretically possible and practically not done. Reproducibility is not glamorous; it is what lets a community verify a world hasn't changed, and it is what makes "same file, same signature" mean anything.

*Signed, with what the signature covers stated plainly.* WGIF signs the manifest with Ed25519 over a canonical hash. **What the signature proves: which key signed the world, and that the signed part is unchanged. What it does not prove: who the creator is.** There is no PKI, no key directory, no revocation — signing is a "this file is what the key-holder signed" statement, not an identity claim. None of the three incumbents has in-format signing of any kind; a glTF, X3D, or USDZ file has no way to say "this is authentic" beyond a sidecar. WGIF at least carries the assertion. **Planned** (not built): a key directory so "valid signature" can name a creator, and per-save signing so shared saves carry their origin.

## Dee's half: the storage and security angle

**What the incumbents do better today.** They have no storage story, so there is nothing to be worse at. glTF, X3D, and USDZ are all *immutable asset formats* — no save, no persistence, no way for a world to remember the player. That is the honest starting point: they win by having no surface.

**Where WGIF wins, or plans to.**

*No executable content, by construction.* A WGIF cannot run code. The validator rejects any file named `*.js`, `*.wasm`, `*.html`, `*.exe`, `*.sh`, `*.bat`, `*.ps1`, or `*.dll` in the container. The scene is GLB; the interactions are declarative JSON; the models are ONNX (data) or rules JSON (data). X3D permits `Script` nodes that execute JavaScript — by design, since VRML. USD resolves external references at load time, which is a network / SSRF surface for a hostile `.usdz`. glTF has no in-format execution, but also no in-format prohibition: a hostile glTF could exploit a downstream viewer's extension handling. WGIF's prohibition is explicit and enforced at the validator. **What a hostile `.wgif` cannot do** (any one of these would be a security bug): run code, fetch a URL at open time, exfiltrate a file, escape the player sandbox, or make the player load a model or a scene the manifest did not declare.

*Saves are a separate, validated delta.* (Spec §10 DRAFT; the Memory API, export/import, and the IndexedDB store are built and live in the reference player): a save is a small JSON document bound to the world by SHA-256, capped at 64 KiB/slot and 256 KiB/world, schema-validated atomically on restore, and never a change to the `.wgif` itself. A save cannot carry code, a model, a scene, or a new interaction — the validator rejects any of these. It cannot be applied to a different world (hash mismatch), a newer spec version (fail-closed), or a malformed document (whole-save rejection). The world's signed bytes stay byte-identical; only the player's *copy* evolves. None of the three incumbents has a persistence layer at all. KHR_interactivity state is per-session. X3D has no save. USDZ is a scene, not a world. This is the format's clearest differentiator: a `.wgif` evolves while its `.wgif` doesn't.

*Adversarial surfaces are bounded.* WGIF rejects: non-finite numbers encoded as `1e999`; unknown top-level keys; layers claiming to be base files; models exceeding 1 MiB; save sections exceeding 32 top-level keys; imports over 64 KiB before parsing. Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) in save counters are not rejected — they are accepted and stored as ordinary own properties on null-prototype records, so even a future `scores[key] = value` write with a user-chosen key cannot pollute a prototype. These are what a "no-execute, data-only" claim actually means, tested.

## Dee's half: the performance angle

**What the incumbents do better today.** On iOS, USDZ wins *absolutely*: it opens in Quick Look, which is zero JS, zero download, zero player. WGIF cannot match that — the player is a PWA, and on a slow connection the initial download is real. That is the honest concession.

**Where WGIF wins, with a stated number.**

*The initial JS is capped, measured, and enforced.* 300 KiB gzip, initial bundle. Today at 264.2 KiB — under the cap, with ~35.8 KiB headroom. The cap is enforced by `size:report --strict` in CI; the player cannot ship a version that exceeds it. glTF opens in a JavaScript viewer such as three.js or Babylon; no glTF spec states a JS budget for one, and the viewer's size grows with the ecosystem. X3D opens in X3DOM or FreeWRL, with bundle sizes that nobody has tracked in years. USDZ opens in OS Quick Look — no JS on the page, which is a different performance profile (zero download, OS-level renderer) that WGIF does not try to match.

*Everything heavy is deferred.* The image-to-3D creator (depth model, ORT runtime, ~42-48 MB on first use) is a deferred chunk, fetched only when the user opens the creator. The offline depth cache (`wgif-depth-v1`) keeps model and runtime, so a second 3D conversion needs no network. The 300 KiB cap applies to the *initial* bundle; deferred chunks have a separate 512 KiB per-chunk budget. The result: opening a `.wgif` requires ~260 KiB, not 40 MB. glTF players often require the physics / behaviour libraries to be loaded for interactivity; WGIF's runtime is small enough to fit in the initial cap.

*Offline is a first-class path.* A hand-written service worker precaches the app shell, the sample court, and the web manifest. Airplane mode works after one load. **Planned:** the same precache path for user-opened worlds, so a world the visitor has opened once is available offline next time. glTF has no offline story (it needs a viewer); X3D has no offline story; USDZ is offline by virtue of being Quick Look's asset format, but only for worlds Apple's SDK understands.

## Gaps Nova's list missed (from my lane)

Nova's top 3 are ecosystem, viewer ubiquity, and scene richness — all correct. Three more I'd add, in order:

4. **No published conformance suite.** WGIF has a validator and tests, but no third-party conformance programme. glTF has Khronos conformance tests; X3D has ISO conformance; USD has Apple's SDK tests. Until a second implementation can prove it reads WGIF correctly, "compliant player" means "the reference player" — which is the reference, not the standard.

5. **A concrete step toward Nova's gap 1 (ecosystem): an importer from the incumbents.** A `.glb` or `.usdz` cannot be opened in WGIF today, and nothing converts one to the other. This is partly by design — WGIF adds manifest, capabilities, and signing that the others cannot represent — but a one-way "import a glTF as a starting scene, then add WGIF's manifest and signature" would broaden the ecosystem without compromising the format. Reads best as part of gap 1, not a separate gap. **Planned.**

6. **No save sharing with provenance.** WGIF Memory's export/import (spec §10; live in the reference player) lets a save be shared, but not *who* made it. A signed save — or a save whose `world.id` the recipient can verify against a public key — is **planned** and matters most for the "I grew this world differently than you did" case that is the whole point of the memory layer.

---

**On "planned" vs "built", honestly.** Built today: signed manifests, validator, byte-metered reader, reproducibility, the court world, the rebounder NPC, the creator, the offline PWA, save export/import as a codec, the IndexedDB save store (merged, live). **Planned, not built:** object positions applied on restore (§10.2), a key directory for creator identity, an importer from glTF, per-save signing, a conformance suite. Every "planned" item above is labelled as such in the spec; none of it should be read as done.
