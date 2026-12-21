import { existsSync, statSync, readFileSync } from "node:fs";
import { projectCartridges } from "../knowledge-graph/cartridge-context.js";
import { cartOfArtifact } from "../knowledge-graph/cartridges.js";
import { resolve, basename } from "node:path";
import { readDiskDirectory } from "../disk-extractor.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ProjectKnowledgeService } from "../project-knowledge/service.js";
import { subjectIdForArtifact, subjectStemForArtifact } from "../project-knowledge/artifact-versions.js";
import { autoAnalyzeExtractedPayloads, summarizeAutoChain } from "../lib/extract-auto-chain.js";
import type { ServerToolContext } from "./types.js";
import { safeHandler } from "./safe-handler.js";
import { validateManifest, mediumDerivationForKind, chainCoverageWarning } from "./loader-manifest.js";
import { registerManifestPayloads } from "./manifest-register.js";
import { sourceArtifactShape } from "../project-knowledge/artifact-header.js";
import { findPayloadEntity, listPayloadEntities } from "../project-knowledge/payload-kinds.js";
import { derivePayloadWindow, formatWindow } from "../project-knowledge/payload-window.js";

const PAYLOAD_FORMATS = [
  "raw", "prg",
  "exomizer-raw", "exomizer-sfx",
  "byteboozer", "byteboozer-lykia",
  "rle",
  "bwc-bitstream", "bwc-raw",
  "pucrunch",
  "unknown",
] as const;

// Span-level provenance enum (mirrors MediumDerivationSchema in project-knowledge/
// types.ts): which representation/loader derived this block→payload relation.
const MEDIUM_DERIVATIONS = ["kernal-directory", "custom-lut", "cart-lut", "registered"] as const;

const mediumSpanSchema = z.union([
  z.object({
    kind: z.literal("sector"),
    track: z.number().int().positive(),
    sector: z.number().int().nonnegative(),
    offsetInSector: z.number().int().nonnegative().optional(),
    length: z.number().int().nonnegative(),
    // Spec 750 — which disk IMAGE this span is on (disk-manifest artifact id OR the
    // image basename, resolved to the id). Omit for a single-disk project or when the
    // image isn't yet attributed (it shows on all disks, badged "unscoped").
    image: z.string().optional(),
    // Spec 784 — the LoaderModel-derived provenance for this span. Default "registered".
    derivedBy: z.enum(MEDIUM_DERIVATIONS).optional(),
  }),
  z.object({
    kind: z.literal("slot"),
    bank: z.number().int().nonnegative(),
    slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH", "EEPROM", "OTHER"]),
    offsetInBank: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
    image: z.string().optional(), // Spec 750 — which cart image (crt-manifest artifact id or basename)
    derivedBy: z.enum(MEDIUM_DERIVATIONS).optional(), // Spec 784
  }),
]);

function textContent(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

// Spec 750 image resolver — resolve a span's `image` (disk-/crt-manifest artifact
// id OR the image's basename/dir) to the manifest artifact id stored as mediumRef.
// Shared by register_payloads_from_manifest; register_payload keeps its own inline
// copy (closure over its already-loaded artifact list).
function makeImageResolver(service: ProjectKnowledgeService): (image?: string) => string | undefined {
  const mediumArtifacts = service.listArtifacts().filter((a) => a.role === "disk-manifest" || a.role === "crt-manifest");
  const normKey = (s: string) => s.toLowerCase().replace(/\.[^.]+$/, "").replace(/[^a-z0-9]/g, "");
  const imageKey = (a: { relativePath?: string; path?: string; title?: string }) => {
    const p = a.relativePath ?? a.path ?? "";
    const parts = p.split("/").filter(Boolean);
    return parts.length >= 2 ? parts[parts.length - 2] : (a.title ?? "");
  };
  return (image?: string): string | undefined => {
    if (!image) return undefined;
    if (mediumArtifacts.some((a) => a.id === image)) return image;
    const want = normKey(image);
    const hit = mediumArtifacts.find((a) => {
      const k = normKey(imageKey(a)), t = normKey(a.title ?? "");
      return k.includes(want) || want.includes(k) || t.includes(want);
    });
    return hit?.id;
  };
}

type SpanArg = { kind: string; track?: number; sector?: number; image?: string };

/** Why `loadedBy` does not prove these spans a boot stage, or undefined when it does. */
function bootStageProblem(service: ProjectKnowledgeService, loadedBy: string, spans: readonly SpanArg[]): string | undefined {
  const first = spans.find((x) => x.kind === "sector");
  if (loadedBy.trim().toLowerCase() === "kernal") {
    if (!first || first.track === undefined || first.sector === undefined) return `loaded_by "kernal" needs medium_spans starting at the file's first sector`;
    const disks = service.listArtifacts().filter((a) => a.kind === "d64" || a.kind === "g64" || a.kind === "d81" || a.kind === "d71" || a.kind === "g71")
      .filter((a) => !first.image || basename(a.path).toLowerCase().includes(first.image.toLowerCase()) || a.id === first.image);
    for (const d of disks) {
      try {
        const dir = readDiskDirectory(d.path);
        if (dir.files.some((f) => f.track === first.track && f.sector === first.sector)) return undefined;
      } catch { /* not readable: not a witness */ }
    }
    return `loaded_by "kernal": no directory entry on ${disks.length ? disks.map((d) => basename(d.path)).join(", ") : "any registered disk"} starts at ${first.track}/${first.sector}. A KERNAL load starts at a directory file; name the boot-stage payload that loads it instead`;
  }
  const loader = listPayloadEntities(service).find((e) => e.id === loadedBy || e.name === loadedBy);
  if (!loader) return `loaded_by "${loadedBy}": no payload has that id or name. Register its loader first (with boot_stage), or say "kernal"`;
  if (!(loader.tags ?? []).includes("boot-stage")) return `loaded_by "${loadedBy}" is not a boot stage itself. The chain starts at the KERNAL: register its loader with boot_stage first`;
  return undefined;
}

export function registerPayloadTools(server: McpServer, ctx: ServerToolContext): void {
  server.tool(
    "register_payload",
    "Register an extracted byte-blob as a first-class payload — the working abstraction across mediums (a disk file, a LUT cart chunk, a hand-carved custom-loader/DD00 block, a PRG). Use after carving a code-derived load (no CBM dir / no on-disk LUT — common in cracks): pass source_prg_path (the carved .prg), load_address, format, and medium_spans (its track/sector on the disk) — it registers the .prg, auto-links the matching disassembly, and the block then shows on the disk view at its T/S, in the memory map at its load address, and in list_payloads with load/fmt/src/asm, exactly like a CBM/LUT-extracted payload. Not for thin name-only records (do NOT use save_entity kind=payload — it omits load/format/source) and not for ASM-only links (use link_payload_to_asm).",
    {
      project_dir: z.string().optional(),
      id: z.string().optional(),
      name: z.string().describe("Human-readable payload name (e.g. 'chunk_42_$8C95', 'engine_4000.prg')."),
      summary: z.string().optional(),
      load_address: z.number().int().min(0).max(0xffff).optional().describe("Where this payload lands at runtime."),
      format: z.enum(PAYLOAD_FORMATS).optional().describe("Format / packer of the source bytes. Default 'unknown'."),
      packer: z.string().optional().describe("Packer name when format is more specific than the enum (e.g. 'lykia-bb2-vM3')."),
      source_artifact_id: z.string().optional().describe("Artifact id of the raw packed bytes (chip dump, disk file, etc.)."),
      source_prg_path: z.string().optional().describe("Path to a carved/extracted .prg (a code-derived custom-loader block). Registered as the source artifact and linked automatically — no need to run project_inventory_sync + look up an id first. Use this OR source_artifact_id."),
      depacked_artifact_id: z.string().optional().describe("Artifact id of the unpacked bytes if a depack ran."),
      asm_artifact_ids: z.array(z.string()).optional().describe("Artifact id(s) of disassembly outputs that cover this payload."),
      content_hash: z.string().optional().describe("Optional sha256/etc. for deduplication."),
      address_start: z.number().int().min(0).max(0xffff).optional().describe("Start of the runtime range covered by this payload. Defaults to load_address."),
      address_end: z.number().int().min(0).max(0xffff).optional().describe("End of the runtime range. Defaults to load_address + length - 1 if depacked."),
      bank: z.number().int().nonnegative().optional(),
      medium_spans: z.array(mediumSpanSchema).optional().describe("Where this payload lives on its source medium — the FULL sector chain, not just the start (a custom-fastloader chain has no auto-traversal; compute + pass every sector). Use sector{track,sector,length} for disk, slot{bank,slot,length} for cart. If the source blob has more bytes than the spans cover, a soft chain-coverage warning is emitted (start-only = the Pawn 168/1329 bug)."),
      tags: z.array(z.string()).optional(),
      boot_stage: z.object({
        loaded_by: z.string().describe("\"kernal\" when the stock DOS loads it (its first sector is a directory entry's start), or the id/name of the boot-stage payload whose code loads it."),
        at: z.string().optional().describe("Where in that loader the load happens (e.g. \"$0205 M-E job READ 18/17\"), read from its listing."),
      }).optional().describe("A boot stage: registered before the data-geometry slot is answered, because the boot chain is what that answer is read from. Proven by its loader: KERNAL (a directory file) or a boot-stage payload already registered. Payloads the game's own loader brings in still wait for data-geometry."),
    },
    safeHandler("register_payload", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);
      // A boot stage is the chain data-geometry is read from, so it may come first — but only one
      // whose loader is on record: the KERNAL (its first sector starts a directory file) or a
      // boot-stage payload registered before it. Everything else keeps waiting for the slot.
      if (args.boot_stage) {
        const why = bootStageProblem(service, args.boot_stage.loaded_by, args.medium_spans ?? []);
        if (why) return { content: [{ type: "text" as const, text: `register_payload refused: boot_stage ${why}` }] };
        args.tags = [...new Set([...(args.tags ?? []), "boot-stage", `loaded-by:${args.boot_stage.loaded_by}`, ...(args.boot_stage.at ? [`loaded-at:${args.boot_stage.at}`] : [])])];
      } else {
        const slotGate = await (await import("../slots/gate.js")).checkSlotGate("register_payload", projectRoot);
        if (!slotGate.allowed) return { content: [{ type: "text" as const, text: slotGate.refusal! }] };
      }
      const addressRange = args.address_start !== undefined && args.address_end !== undefined
        ? { start: args.address_start, end: args.address_end, bank: args.bank }
        : args.load_address !== undefined
          ? { start: args.load_address, end: args.load_address, bank: args.bank }
          : undefined;

      // BUG-024 — accept a carved .prg PATH directly: register it as an artifact
      // and use it as the source (no project_inventory_sync + id lookup first).
      let sourceArtifactId = args.source_artifact_id;
      if (!sourceArtifactId && args.source_prg_path) {
        const prgAbs = resolve(projectRoot, args.source_prg_path);
        if (!existsSync(prgAbs)) throw new Error(`source_prg_path not found: ${prgAbs}`);
        ctx.tryRegisterKnowledgeArtifacts(projectRoot, {
          toolName: "register_payload",
          title: `Payload source: ${basename(prgAbs)}`,
          parameters: { name: args.name },
          inputs: [],
          outputs: [{
            path: prgAbs, ...sourceArtifactShape(args.format, prgAbs), scope: "generated",
            role: "payload-source", producedByTool: "register_payload",
          }],
        });
        sourceArtifactId = service.listArtifacts().find((a) => a.path === prgAbs)?.id;
        if (!sourceArtifactId) throw new Error(`failed to register source .prg: ${prgAbs}`);
      }

      // BUG-024 — auto stem-match disassembly artifacts (block_X.prg ↔
      // block_X_disasm.asm/.tas) so list_payloads shows asm coverage, like the
      // extraction pipeline does. Explicit asm_artifact_ids override.
      //
      // The match is the SUBJECT, not the basename: the renderer writes the
      // listing beside the .prg it came from, and a project holding three disks
      // holds three `pl0_disasm.asm` that are three different payloads' code.
      // A bare-name match is kept as a fallback for a listing written somewhere
      // else — but only while it is unambiguous, because picking one of three
      // is the defect, not the remedy.
      let asmArtifactIds = args.asm_artifact_ids;
      if ((!asmArtifactIds || asmArtifactIds.length === 0) && sourceArtifactId) {
        const all = service.listArtifacts();
        const byId = new Map(all.map((a) => [a.id, a] as const));
        const src = byId.get(sourceArtifactId);
        if (src) {
          const isAsm = (a: typeof all[number]) =>
            a.id !== src.id
            && (a.format === "asm" || a.format === "tass" || /\.(asm|tass|tas)$/i.test(a.path ?? a.relativePath ?? ""));
          const lookup = (id: string) => byId.get(id);
          const subject = subjectIdForArtifact(src, lookup);
          let matched = all.filter((a) => isAsm(a) && subjectIdForArtifact(a, lookup) === subject).map((a) => a.id);
          if (matched.length === 0) {
            const stem = subjectStemForArtifact(src);
            const byName = all.filter((a) => isAsm(a) && subjectStemForArtifact(a) === stem);
            const subjects = new Set(byName.map((a) => subjectIdForArtifact(a, lookup)));
            if (subjects.size === 1) matched = byName.map((a) => a.id);
          }
          if (matched.length > 0) asmArtifactIds = matched;
        }
      }

      // Spec 750 — resolve a span's `image` (disk-/crt-manifest artifact id OR the
      // image's basename/dir) to the manifest artifact id stored as mediumRef. No
      // match (or omitted) ⇒ undefined ⇒ unscoped (shown on all images, badged).
      const mediumArtifacts = service.listArtifacts().filter((a) => a.role === "disk-manifest" || a.role === "crt-manifest");
      const normKey = (s: string) => s.toLowerCase().replace(/\.[^.]+$/, "").replace(/[^a-z0-9]/g, "");
      const imageKey = (a: { relativePath?: string; path?: string; title?: string }) => {
        const p = a.relativePath ?? a.path ?? "";
        const parts = p.split("/").filter(Boolean);
        const parent = parts.length >= 2 ? parts[parts.length - 2] : (a.title ?? "");
        return parent;
      };
      const resolveImage = (image?: string): string | undefined => {
        if (!image) return undefined;
        if (mediumArtifacts.some((a) => a.id === image)) return image;
        const want = normKey(image);
        const hit = mediumArtifacts.find((a) => {
          const k = normKey(imageKey(a)), t = normKey(a.title ?? "");
          return k.includes(want) || want.includes(k) || t.includes(want);
        });
        return hit?.id;
      };

      // Spec 867 D1 — the window this payload occupies while it is loaded. The
      // caller may state it outright (address_start/address_end); otherwise it is
      // the load address plus the byte length of the bytes being registered.
      let sourceBytes: number | undefined;
      if (sourceArtifactId) {
        const srcPath0 = service.listArtifacts().find((a) => a.id === sourceArtifactId)?.path;
        if (srcPath0 && existsSync(srcPath0)) sourceBytes = statSync(srcPath0).size;
      }
      const payloadWindow = derivePayloadWindow(
        { payloadLoadAddress: args.load_address, payloadFormat: args.format, addressRange },
        sourceBytes,
      );

      const entity = service.saveEntity({
        id: args.id,
        kind: "payload",
        name: args.name,
        summary: args.summary,
        addressRange,
        payloadWindow,
        mediumSpans: args.medium_spans?.map((span) => span.kind === "sector"
          ? { kind: "sector", track: span.track, sector: span.sector, offsetInSector: span.offsetInSector ?? 0, length: span.length, mediumRef: resolveImage(span.image), derivedBy: span.derivedBy ?? "registered" }
          : { kind: "slot", bank: span.bank, slot: span.slot, offsetInBank: span.offsetInBank, length: span.length, mediumRef: resolveImage(span.image), derivedBy: span.derivedBy ?? "registered" }),
        payloadLoadAddress: args.load_address,
        payloadFormat: args.format,
        payloadPacker: args.packer,
        payloadSourceArtifactId: sourceArtifactId,
        payloadDepackedArtifactId: args.depacked_artifact_id,
        payloadAsmArtifactIds: asmArtifactIds,
        payloadContentHash: args.content_hash,
        artifactIds: [
          ...(sourceArtifactId ? [sourceArtifactId] : []),
          ...(args.depacked_artifact_id ? [args.depacked_artifact_id] : []),
          ...(asmArtifactIds ?? []),
        ],
        tags: args.tags,
      });
      // Spec 784 GAP 4 — soft chain-completeness guard: if the extracted source blob has
      // MORE bytes than the declared sector spans cover, the chain is incomplete
      // (start-only = the Pawn 168/1329 bug). Warn; never block the registration.
      const fileBytes = sourceBytes;
      const coverageWarn = chainCoverageWarning(entity.name, fileBytes, args.medium_spans ?? [], { format: args.format, packer: args.packer });
      return textContent([
        `Payload registered.`,
        `ID: ${entity.id}`,
        `Name: ${entity.name}`,
        `Load: ${entity.payloadLoadAddress !== undefined ? `$${entity.payloadLoadAddress.toString(16)}` : "(none)"}`,
        `Window: ${formatWindow(entity.payloadWindow)}`,
        `Format: ${entity.payloadFormat ?? "unknown"}`,
        `Source artifact: ${entity.payloadSourceArtifactId ?? "(none)"}`,
        `Depacked artifact: ${entity.payloadDepackedArtifactId ?? "(none)"}`,
        `ASM artifacts: ${(entity.payloadAsmArtifactIds ?? []).length}`,
        ...(coverageWarn ? [``, `⚠ Chain coverage: ${coverageWarn}`] : []),
      ].join("\n"));
    },
));

  server.tool(
    "register_payloads_from_manifest",
    "Bulk-register every payload from a loader-extraction manifest — the medium-agnostic path from a per-project extractor's output to first-class C64RE payloads. Reads + validates the manifest JSON (loaderModels[] + payloads[] each with derivedBy=LoaderModel-id and its FULL ordered medium spans), then registers each payload with its full medium_spans (never start-only — the Pawn 168/1329 bug), the span-level provenance derived from its LoaderModel kind, a content hash, its source blob, and an evidence link to the manifest. Idempotent (stable per-name id + hash dedup). Disk-sector and cart-slot spans register through the SAME path. Full manifest field reference + a worked example: docs/extraction-manifest-reference.md. extract_disk auto-emits this shape for the stock-DOS layer (extraction-manifest.json). Use after authoring a per-project extractor; not for a single hand-carved block (use register_payload).",
    {
      project_dir: z.string().optional(),
      manifest_path: z.string().describe("Path (relative to the project) to the extractor manifest JSON."),
    },
    safeHandler("register_payloads_from_manifest", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);
      const manifestAbs = resolve(projectRoot, args.manifest_path);
      if (!existsSync(manifestAbs)) throw new Error(`manifest_path not found: ${manifestAbs}`);

      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(manifestAbs, "utf8"));
      } catch (e) {
        throw new Error(`manifest is not valid JSON: ${(e as Error).message}`);
      }
      const result = validateManifest(raw);
      if (!result.ok || !result.manifest) {
        throw new Error(
          `invalid manifest:\n- ${result.errors.join("\n- ")}\n\n` +
          `Shape: { manifestVersion:1, extractor, loaderModels[{id,kind}], payloads[{name, derivedBy=<a loaderModels[].id>, spans[{kind:"sector",track,sector,length}] }] }.\n` +
          `Full field reference + a worked example: docs/extraction-manifest-reference.md. ` +
          `extract_disk auto-emits this shape for the stock-DOS layer as extraction-manifest.json.`,
        );
      }
      const manifest = result.manifest;

      // Register the manifest file itself as an aggregator artifact so each payload
      // carries an evidence link back to it.
      ctx.tryRegisterKnowledgeArtifacts(projectRoot, {
        toolName: "register_payloads_from_manifest",
        title: `Loader manifest: ${basename(manifestAbs)}`,
        parameters: { extractor: manifest.extractor },
        inputs: [],
        outputs: [{
          path: manifestAbs, kind: "manifest", scope: "analysis",
          role: "extraction-manifest", format: "json",
          producedByTool: "register_payloads_from_manifest",
        }],
      });
      const manifestArtifactId = service.listArtifacts().find((a) => a.path === manifestAbs)?.id;

      const resolveImage = makeImageResolver(service);
      const registerSourceArtifact = (bytesAbs: string, format: "prg" | "raw", name: string): string | undefined => {
        ctx.tryRegisterKnowledgeArtifacts(projectRoot, {
          toolName: "register_payloads_from_manifest",
          title: `Payload source: ${basename(bytesAbs)}`,
          parameters: { name },
          inputs: [],
          outputs: [{
            path: bytesAbs, ...sourceArtifactShape(format), scope: "generated",
            role: "payload-source", producedByTool: "register_payloads_from_manifest",
          }],
        });
        return service.listArtifacts().find((a) => a.path === bytesAbs)?.id;
      };

      const { registered, perModel, warnings } = registerManifestPayloads({
        service, projectRoot, manifest, manifestArtifactId, resolveImage, registerSourceArtifact,
      });

      const modelLines = manifest.loaderModels.map((lm) =>
        `  - ${lm.id} (${lm.kind})${lm.indexLocation ? ` @ ${lm.indexLocation}` : ""}: ${perModel[lm.id] ?? 0} payload(s)`);
      return textContent([
        `Registered ${registered} payload(s) from ${basename(manifestAbs)}.`,
        `Extractor: ${manifest.extractor}`,
        `LoaderModels (${manifest.loaderModels.length}):`,
        ...modelLines,
        `Manifest artifact: ${manifestArtifactId ?? "(unregistered)"}`,
        `Idempotent: re-run updates in place (stable per-name id + content-hash dedup).`,
        // Spec 784 GAP 4 — surface incomplete-chain warnings (soft; registration stood).
        ...(warnings.length ? [``, `⚠ Chain coverage (${warnings.length}):`, ...warnings.map((w) => `  - ${w}`)] : []),
      ].join("\n"));
    },
));

  server.tool(
    "validate_extraction",
    "Use to validate a per-project extractor's manifest against the loader-lens READ-SET — the ground truth the REAL loader produced, one lane per medium. DISK (BLOCK_READ, `drive-mechanism` domain): which physical track/sector the drive actually latched GCR bytes off, in read order; drive-side truth, immune to the write-time buffering that made the old landing-map source lie. A run proves use, never non-use, so the answer leads with coverage ('this run reached X of N payloads') and sorts every sector span into: matched; not seen in this run (never fails — most of a big manifest is not reached by one run); read past it (the run read this payload's spans on both sides of a sector the manifest names but never took — fails when the capture carries BLOCK_READ2 (0x37) records, whose sector credit is exact; on a legacy BLOCK_READ (0x35)-only capture the credit may be one sector off, so it is reported and does not fail; a sector the head only passed, header bytes without data bytes, counts as not taken); mismatch (the sector was read but its bytes landed where no claiming payload puts them, from the landing map of the same capture, raw payloads with a loadAddress only — fails). Read blocks the manifest missed are listed as unclaimed. CART (CART_READ, `cart-read` domain): which bank served which window and over which offsets while the CPU read out of it; chip-side truth. WHAT THE READ-SET PROVES: used-in-THIS-run, never unused — a run that did not reach level 90 says nothing about level 90's bank. So a slot span this run did not touch is reported 'not seen in this run' and NEVER fails the verdict. The cart branch, like the disk branch, fails only on what a run can actually contradict: the run demonstrably read a payload and read PAST a span it never read. Sparse observations (fewer served reads than the bounding range spans) are marked as the weak matches they are. Cart reads no span claims are reported too — code executing out of a bank lands there, so they are leads, not defects. Records a validation finding (confirmation on pass, refutation on fail) with an evidence link to the capture, and warns if the manifest's imageIdentity names a different image than the capture ran. Run after register_payloads_from_manifest. Not for registering the payloads themselves (use register_payloads_from_manifest). Inputs: capture_path (.c64retrace armed with drive-mechanism and/or cart-read), manifest_path.",
    {
      project_dir: z.string().optional(),
      capture_path: z.string().describe("Path to the loader-lens .c64retrace capture (drive-mechanism domain for disk spans, cart-read domain for cart slot spans; both may be armed in one capture)."),
      manifest_path: z.string().describe("Path to the extractor manifest JSON."),
      min_run_len: z.number().int().positive().optional(),
    },
    safeHandler("validate_extraction", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);

      const manifestAbs = resolve(projectRoot, args.manifest_path);
      if (!existsSync(manifestAbs)) throw new Error(`manifest_path not found: ${manifestAbs}`);
      const mres = validateManifest(JSON.parse(readFileSync(manifestAbs, "utf8")));
      if (!mres.ok || !mres.manifest) throw new Error(`invalid manifest:\n- ${mres.errors.join("\n- ")}`);

      const captureAbs = resolve(projectRoot, args.capture_path);
      if (!existsSync(captureAbs)) throw new Error(`capture_path not found: ${captureAbs}`);
      const { readSetsFromCaptureFile } = await import("../trace/loader-lens.js");
      // ONE streaming pass for both lanes and the identity block. This used to be
      // three full reads of a file that is routinely gigabytes (BUG-052). Spec 785
      // C2 — the cart lane comes out of the SAME capture; empty unless the trace
      // armed the `cart-read` domain, and then slot spans are skipped as before.
      const { readSet, cartReadSet, landings, landingsError, stackNote, meta: captureMeta } = readSetsFromCaptureFile(captureAbs);
      // Spec 785 C3 — name the run in every claim; a lower bound is only meaningful
      // with its capture attached.
      const runLabel = `run ${basename(captureAbs)}`;

      const { validateExtraction } = await import("./validate-extraction.js");
      const result = validateExtraction(readSet, mres.manifest, { cartReadSet, runLabel, landings: landings ?? undefined });

      // Spec 785 §4.1 — a manifest can describe a different image than the one that ran.
      // `imageIdentity` is an unknown key the schema strips, so read it off the raw JSON.
      const rawManifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as {
        imageIdentity?: { sha256?: string; file?: string; path?: string };
      };
      const manifestSha = rawManifest.imageIdentity?.sha256;
      const imageWarnings: string[] = [];
      if (manifestSha && captureMeta.mediaSha && manifestSha !== captureMeta.mediaSha) {
        imageWarnings.push(
          `⚠ IMAGE MISMATCH — the manifest's spans address ${rawManifest.imageIdentity?.file ?? rawManifest.imageIdentity?.path ?? "another image"} (sha256 ${manifestSha.slice(0, 16)}…) but ${runLabel} ran ${captureMeta.mediaName ?? "an image"} (sha256 ${captureMeta.mediaSha.slice(0, 16)}…). Every result below compares spans of one image against reads of another.`);
      } else if (manifestSha && !captureMeta.mediaSha) {
        imageWarnings.push(
          `Note: the manifest is bound to ${rawManifest.imageIdentity?.file ?? rawManifest.imageIdentity?.path ?? "an image"} (sha256 ${manifestSha.slice(0, 16)}…); the capture carries no media identity, so THAT the run used the same image is unverified here.`);
      }

      // Register the capture as an evidence artifact (soft — never break the verdict).
      let captureArtifactId: string | undefined;
      try {
        ctx.tryRegisterKnowledgeArtifacts(projectRoot, {
          toolName: "validate_extraction",
          title: `Loader-lens capture: ${basename(captureAbs)}`,
          parameters: { extractor: mres.manifest.extractor },
          inputs: [],
          outputs: [{ path: captureAbs, kind: "manifest", scope: "analysis", role: "loader-lens-capture", format: "json", producedByTool: "validate_extraction" }],
        });
        captureArtifactId = service.listArtifacts().find((a) => a.path === captureAbs)?.id;
      } catch { /* soft */ }

      // Record the verdict as a finding (soft).
      try {
        service.saveFinding({
          kind: result.verdict === "pass" ? "confirmation" : "refutation",
          title: `Extraction ${result.verdict}: ${mres.manifest.extractor} (${runLabel} reached ${result.payloadsReached} of ${result.payloadsTotal} payloads; ${result.matchedSpans} spans matched, ${result.mismatched.length} mismatched, ${result.readPast.length} read past)`,
          summary: [
            `Manifest ${basename(manifestAbs)} vs loader-lens ${basename(captureAbs)}.`,
            `${runLabel} reached ${result.payloadsReached} of ${result.payloadsTotal} payloads. Sector spans: ${result.matchedSpans} matched, ${result.notSeenSpans} NOT SEEN in ${runLabel} (not a refutation — a run proves use, never non-use), ${result.readPast.length} read past${result.readPastFails ? "" : " (reported only: legacy capture)"}, ${result.mismatched.length} mismatched; unclaimed reads ${result.unclaimed.length}.`,
            ...(result.cart.evaluated
              // Spec 785 C3 — every cart count is a statement about THIS run.
              ? [`Cart slot spans ${result.cart.slotSpans}: ${result.cart.confirmedSpans} read in ${runLabel}, ${result.cart.partialSpans} partly read, ${result.cart.notSeenSpans} NOT SEEN in ${runLabel} (not a refutation — the read-set proves used, never unused), ${result.cart.conflicts.length} contradicted by ${runLabel}.`]
              : [`Cart slot spans skipped: ${result.skippedSlotSpans} (${result.cart.reason}).`]),
            ...imageWarnings,
            ...(result.readSetNote ? [`NOTE: ${result.readSetNote}.`] : []),
            ...result.mismatched.slice(0, 20).map((m) => `  MISMATCH ${m.payload} T${m.track}/S${m.sector}: ${m.reason}`),
            ...result.readPast.slice(0, 20).map((m) => `  READ PAST ${m.payload} T${m.track}/S${m.sector}: ${m.reason}`),
            ...result.cart.conflicts.slice(0, 20).map((c) => `  CONFLICT ${c.payload} bank ${c.bank} ${c.slot}: ${c.reason}`),
          ].join("\n"),
          evidence: captureArtifactId ? [{ kind: "artifact" as const, title: "loader-lens capture", artifactId: captureArtifactId, capturedAt: new Date().toISOString() }] : undefined,
          tags: ["extraction-validation", `verdict:${result.verdict}`],
        });
      } catch { /* soft */ }

      const c = result.cart;
      const h = (n: number) => `$${n.toString(16).toUpperCase().padStart(4, "0")}`;
      const lines = [
        // Spec 907 D4 — the answer leads with what the run covered; the verdict is
        // only as wide as that.
        `Coverage: ${runLabel} reached ${result.payloadsReached} of ${result.payloadsTotal} payload(s) with sector spans${c.evaluated ? `, ${c.payloadsSeenInRun} of ${c.payloadsTotal} with slot spans` : ""}. The rest were not seen in ${runLabel} — a run proves use, never non-use.`,
        `Extraction validation: ${result.verdict.toUpperCase()}`,
        `Manifest: ${mres.manifest.extractor} (${basename(manifestAbs)})`,
        `Capture: ${basename(captureAbs)} — ${readSet.length} block-read(s), ${cartReadSet.length} cart residenc(ies)`,
        ...imageWarnings,
        ...(result.readSetNote ? [`NOTE: ${result.readSetNote}.`] : []),
        ``,
        `DISK (BLOCK_READ)  sector spans: ${result.matchedSpans} matched  ${result.notSeenSpans} not seen in ${runLabel} (not a refutation)  ${result.readPast.length} read past${result.readPastFails ? "" : " (reported only: legacy capture)"}  ${result.mismatched.length} mismatched  |  unclaimed reads ${result.unclaimed.length}`,
        ...(stackNote ? [`  NOTE: ${stackNote} — "mismatched" cannot judge the bytes of a stack-buffered copy in this capture.`] : []),
        ...(result.landingsEvaluated
          ? []
          : [`  (landing map unavailable${landingsError ? `: ${landingsError}` : ""} — "mismatched" was not judged, only matched / not seen / read past)`]),
        ...result.readPast.slice(0, 30).map((m) => `  ${result.readPastFails ? "✗" : "!"} read past ${m.payload} T${m.track}/S${m.sector} — ${m.reason}`),
        ...result.mismatched.slice(0, 30).map((m) => `  ✗ mismatch ${m.payload} T${m.track}/S${m.sector} — ${m.reason}`),
        ...result.unclaimed.slice(0, 15).map((u) => `  ? unclaimed read T${u.track}/S${u.sector} (${u.bytes} B)`),
        ``,
        ...(c.evaluated
          ? [
              // Spec 785 C3 — the run is named on every line that reports a read-set fact.
              `CART (CART_READ)  ${c.banksReadInRun} (bank, slot) pair(s) read in ${runLabel}, ${c.residencies} residenc(ies), ${c.servedReads} served read(s)`,
              `  slot spans ${c.slotSpans} over ${c.payloadsTotal} payload(s); ${c.payloadsSeenInRun} payload(s) seen in ${runLabel} (${c.payloadsSolidInRun} on a full-sweep read)`,
              `  ✓ read in ${runLabel}:        ${c.confirmedSpans}${c.weakConfirmedSpans ? ` (${c.weakConfirmedSpans} backed only by a bounding hull — WEAK, not proof)` : ""}`,
              `  ~ partly read in ${runLabel}:  ${c.partialSpans}`,
              `  · NOT SEEN in ${runLabel}:     ${c.notSeenSpans}  — the read-set proves used, never unused: this is not a refutation`,
              ...(c.unmappableSpans ? [`  – no lane counterpart (EEPROM/OTHER): ${c.unmappableSpans}`] : []),
              `  ✗ contradicted by ${runLabel}: ${c.conflicts.length}`,
              ...c.conflicts.slice(0, 30).map((x) => `      ✗ ${x.payload} bank ${x.bank} ${x.slot} ${h(x.offsetInBank)}+${x.length} — ${x.reason}`),
              ...(c.truncated.length ? [`  ! trailing span(s) of a seen payload not read (${runLabel} may have ended mid-payload): ${c.truncated.length}`] : []),
              ...c.truncated.slice(0, 10).map((x) => `      ! ${x.payload} bank ${x.bank} ${x.slot} ${h(x.offsetInBank)}+${x.length}`),
              `  ? read in ${runLabel}, claimed by no span: ${c.unclaimedReads.length} range(s) — code executing out of a bank lands here too, so these are leads, not defects`,
              ...c.unclaimedReads.slice(0, 15).map((u) => `      ? bank ${u.bank} ${u.slotName} ${h(u.offLo)}-${h(u.offHi)}${u.sparse ? " (sparse observation)" : ""}`),
            ]
          : [`CART (CART_READ)  ${result.skippedSlotSpans} slot span(s) NOT validated — ${c.reason}`]),
      ];
      return textContent(lines.join("\n"));
    },
));

  server.tool(
    "list_loader_models",
    "List the recovered LoaderModels for the project — the per-medium loaders (id, kind, index location, backing disasm) that produced the registered payloads. A medium hosts N; each payload's derivedBy references one. Use to see how a medium's blocks are attributed across its distinct loaders; not for creating them (use register_payloads_from_manifest).",
    {
      project_dir: z.string().optional(),
    },
    safeHandler("list_loader_models", async (args) => {
      const service = new ProjectKnowledgeService(ctx.projectDir({ projectDir: args.project_dir }));
      const models = service.listLoaderModels();
      if (!models.length) {
        return textContent("No LoaderModels recorded. Register payloads via register_payloads_from_manifest.");
      }
      // Spec 784 (GAP 2): count every payload-bearing entity kind (a DOS file is a
      // `disk-file`, a cart chunk `cart-chunk`, etc.), not only `payload` — else a
      // kernal-directory model's DOS files read as 0.
      const payloads = listPayloadEntities(service);
      const lines = [`${models.length} LoaderModel(s):`];
      for (const m of models) {
        const n = payloads.filter((p) => p.payloadLoaderModelId === m.id).length;
        lines.push(`- ${m.id} (${m.kind})${m.indexLocation ? ` @ ${m.indexLocation}` : ""} — ${n} payload(s)${m.disasmArtifactId ? `, disasm ${m.disasmArtifactId}` : ""}`);
        if (m.notes) lines.push(`    ${m.notes}`);
      }
      return textContent(lines.join("\n"));
    },
));

  server.tool(
    "link_payload_to_lut_row",
    "Record WHICH ROW of which table claims this payload — the claim that turns a guessed span into a checkable one. Use after describing the table (declare_lut_descriptor) and resolving its rows: attach the row that points at this payload's bytes. The row itself is never stored, only this pair, because under a columns-layout table a row has no single address — its identity IS (table, index). Not for the table's shape (declare_lut_descriptor) or for reading rows back (resolve_lut_rows). Inputs: payload id, descriptor id, row index. Returns: the updated payload. Idempotent.",
    {
      project_dir: z.string().optional(),
      payload_id: z.string(),
      descriptor_id: z.string(),
      row_index: z.number().int().nonnegative(),
    },
    safeHandler("link_payload_to_lut_row", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);
      const found = findPayloadEntity(service, args.payload_id);
      if ("refusal" in found) throw new Error(found.refusal);
      const payload = found.payload;
      const lut = service.getLutDescriptor(args.descriptor_id);
      if (!lut) throw new Error(`No table ${args.descriptor_id}. Describe it first with declare_lut_descriptor, or list them with list_lut_descriptors.`);
      if (lut.rowCount !== undefined && args.row_index >= lut.rowCount) {
        throw new Error(`Table "${lut.name}" has ${lut.rowCount} rows; row ${args.row_index} is past the end.`);
      }
      service.saveEntity({
        id: payload.id,
        kind: payload.kind,
        name: payload.name,
        payloadClaimedByLutId: lut.id,
        payloadClaimedByRow: args.row_index,
      });
      return textContent(`payload ${payload.id} is claimed by ${lut.name} row ${args.row_index} (${lut.id}).`);
    },
));

  server.tool(
    "link_payload_to_asm",
    "Attach an ASM artifact to a payload entity when the automatic stem-match is wrong. Use after registering a disassembly that covers a payload's bytes. Not for creating the payload (use the extraction tools) or generic entity links (use link_entities). Inputs: payload id, asm artifact id, optional remove=true to take that asm artifact off the payload instead of adding it (the artifact stays registered; once off, unregister_files can take a superseded listing out). Returns: updated payload. Idempotent.",
    {
      project_dir: z.string().optional(),
      payload_id: z.string(),
      asm_artifact_id: z.string(),
      remove: z.boolean().optional().describe("true = take this asm artifact off the payload instead of adding it; the artifact itself stays registered."),
    },
    safeHandler("link_payload_to_asm", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const slotGate = await (await import("../slots/gate.js")).checkSlotGate("link_payload_to_asm", projectRoot);
      if (!slotGate.allowed) return { content: [{ type: "text" as const, text: slotGate.refusal! }] };
      const service = new ProjectKnowledgeService(projectRoot);
      const found = findPayloadEntity(service, args.payload_id);
      if ("refusal" in found) throw new Error(found.refusal);
      const payload = found.payload;
      const next = new Set(payload.payloadAsmArtifactIds ?? []);
      if (args.remove) {
        if (!next.has(args.asm_artifact_id)) {
          return textContent(`payload ${payload.id} does not link ${args.asm_artifact_id}; nothing changed (still ${next.size} asm artifact(s)).`);
        }
        next.delete(args.asm_artifact_id);
        service.saveEntity({
          id: payload.id,
          kind: payload.kind,
          name: payload.name,
          payloadAsmArtifactIdsRemove: [args.asm_artifact_id],
        });
        return textContent(`payload ${payload.id} now links ${next.size} asm artifact(s).`);
      }
      next.add(args.asm_artifact_id);
      service.saveEntity({
        id: payload.id,
        kind: payload.kind,
        name: payload.name,
        payloadAsmArtifactIds: [...next],
      });
      return textContent(`payload ${payload.id} now links ${next.size} asm artifact(s).`);
    },
));

  server.tool(
    "link_payload_to_runtime",
    "Record a runtime-trace artifact that proves where this payload lands at runtime. Used by the memory-map view to tag the runtime range as 'has trace evidence'.",
    {
      project_dir: z.string().optional(),
      payload_id: z.string(),
      trace_artifact_id: z.string(),
      load_address: z.number().int().min(0).max(0xffff).optional().describe("Override / record the payload's runtime load address if not already set."),
    },
    safeHandler("link_payload_to_runtime", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);
      const found = findPayloadEntity(service, args.payload_id);
      if ("refusal" in found) throw new Error(found.refusal);
      const payload = found.payload;
      const artifactIds = new Set(payload.artifactIds);
      artifactIds.add(args.trace_artifact_id);
      service.saveEntity({
        id: payload.id,
        kind: payload.kind,
        name: payload.name,
        artifactIds: [...artifactIds],
        payloadLoadAddress: args.load_address ?? payload.payloadLoadAddress,
      });
      return textContent(`payload ${payload.id} linked to runtime trace ${args.trace_artifact_id}.`);
    },
));

  server.tool(
    "list_payloads",
    "List every payload entity in the project (extracted/loadable byte-blobs), each with the WINDOW it occupies while it is loaded. Use to see payloads and their disassembly coverage, and — with `address` — to ask who claims one address: on a machine built out of overlays several payloads share a window, so the answer is the claimants, plus which of them the load call in the code says is there. Not for files/artifacts on disk (use list_artifacts) and not for the nodes at an address (use graph_find). Inputs: optional address, format, limit. Returns: name, load address, window, format, source artifact, ASM count per payload.",
    {
      project_dir: z.string().optional(),
      format: z.enum(PAYLOAD_FORMATS).optional().describe("Filter by format."),
      address: z.string().optional().describe("A hex address ($7400 / 7400). Answers who claims it: the payloads whose WINDOW covers that address, and — where the project can say — which of them is in the window, decided by the load call that puts it there. On a machine built out of overlays this question has no single answer, and the list is the answer."),
      limit: z.number().int().positive().max(500).optional(),
    },
    safeHandler("list_payloads", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);
      const all = listPayloadEntities(service);
      // Spec 867 D2/D3 — an address names its claimants, and the reading decides
      // between them where it can. No capture here: this door does not touch the
      // machine, so the bytes are never consulted and never pretended to be.
      let context: string[] = [];
      let queried: number | undefined;
      if (args.address !== undefined) {
        const address = parseInt(args.address.replace(/^\$/u, ""), 16);
        if (!Number.isInteger(address) || address < 0 || address > 0xffff) throw new Error(`address "${args.address}" is not a 16-bit hex address`);
        const { Graph } = await import("../knowledge-graph/query.js");
        const { windowResidency, mediaFromEntities, formatWindowResidency } = await import("../symbols/window-residency.js");
        const graph = Graph.open(projectRoot);
        try {
          const r = await windowResidency({
            projectDir: projectRoot, store: graph.store, address,
            media: mediaFromEntities(service.listEntities().filter((e) => e.kind === "payload" || e.payloadLoadAddress !== undefined)),
          });
          context = formatWindowResidency(r);
          queried = address;
        } finally { graph.close(); }
      }
      // A payload answers an address exactly when the window the listing prints for it covers that address. The
      // id names no window (a cartridge chip's id carries its cartridge and bank, not an owner), so the id is not read.
      const byAddress = queried !== undefined
        ? all.filter((p) => { const w = derivePayloadWindow(p); return w !== undefined && w.space !== "drv" && w.start <= queried! && queried! <= w.end; })
        : all;
      const filtered = args.format ? byAddress.filter((p) => p.payloadFormat === args.format) : byAddress;
      const slice = filtered.slice(0, args.limit ?? 100);
      const lines: string[] = [];
      if (context.length) { lines.push(...context); lines.push(``); }
      lines.push(`Payloads: ${filtered.length}${filtered.length !== all.length || queried !== undefined || args.format ? ` (of ${all.length})` : ""}`);
      lines.push(``);
      for (const p of slice) {
        const load = p.payloadLoadAddress !== undefined ? `$${p.payloadLoadAddress.toString(16).padStart(4, "0")}` : "—";
        const fmt = p.payloadFormat ?? "?";
        const asm = (p.payloadAsmArtifactIds ?? []).length;
        const source = p.payloadSourceArtifactId ?? "—";
        // Spec 750 Decision 7 — surface the CLAIM. A payload nobody's table points at
        // is not the same as one a row claims, and the difference is the whole point of
        // recording the row; a store that renders nowhere is why the old one stayed empty.
        const claim = p.payloadClaimedByLutId
          ? ` claim=${p.payloadClaimedByLutId}#${p.payloadClaimedByRow ?? "?"}`
          : "";
        // Spec 867 D1 — the window it occupies while it is loaded. Recorded on a
        // payload registered since 867, derived from the load address and the
        // extent otherwise, so an older project answers the same question.
        const win = derivePayloadWindow(p);
        const window = win ? ` win=${formatWindow(win)}${p.payloadWindow ? "" : "*"}` : "";
        lines.push(`  ${p.id} | ${p.name} | load=${load}${window} fmt=${fmt} asm=${asm} src=${source}${claim}`);
      }
      if (slice.some((p) => p.payloadWindow === undefined && derivePayloadWindow(p) !== undefined)) {
        lines.push(``);
        lines.push(`* the window was derived from the load address and the extent — this payload was registered before the window was recorded, and nothing was rewritten.`);
      }
      if (slice.length < filtered.length) {
        lines.push(``);
        lines.push(`(${filtered.length - slice.length} more — raise limit to see)`);
      }
      return textContent(lines.join("\n"));
    },
));

  server.tool(
    "bulk_create_cart_chunk_payloads",
    "Use after extract_crt to promote all cartridge LUT chunks to payload entities in the project knowledge store — run once per cartridge to make every bank/slot chunk visible for analysis, linking, and ASM output. Not for single-chunk operations (use link_cart_chunk_to_asm or record_cart_chunk_packer) or for disk payloads (use extract_disk). Inputs: project dir (optional); dry_run=true previews without writing. Writes payload entities to the knowledge store; the cartridge layout view reflects them after build_all_views.",
    {
      project_dir: z.string().optional(),
      dry_run: z.boolean().optional(),
    },
    safeHandler("bulk_create_cart_chunk_payloads", async (args) => {
      const projectRoot = ctx.projectDir({ projectDir: args.project_dir });
      const service = new ProjectKnowledgeService(projectRoot);
      const cartView = service.buildCartridgeLayoutView().view;
      const artifacts = service.listArtifacts();
      // Spec 909: a chunk is a chunk OF A CARTRIDGE. The tag that says "already promoted" carries the cartridge, or the
      // second cartridge's bank-0 chunk would read as the first one's and never be promoted. A tag written before 909
      // has none; its cartridge is the one its payload's source file came out of.
      const heldCarts = projectCartridges(projectRoot);
      const existingTags = new Set<string>();
      for (const entity of listPayloadEntities(service)) {
        for (const tag of entity.tags ?? []) {
          if (!tag.startsWith("cart-chunk:")) continue;
          const rest = tag.slice("cart-chunk:".length);
          if (!/^\d+:(?:ROML|ROMH|ULTIMAX_ROMH|EEPROM|OTHER):/u.test(rest)) { existingTags.add(tag); continue; }
          const from = cartOfArtifact(artifacts, heldCarts, entity.payloadSourceArtifactId ?? entity.artifactIds?.[0]);
          existingTags.add(from ? `cart-chunk:${from.cart}:${rest}` : tag);
        }
      }
      const chipArtifactByPath = new Map<string, string>();
      for (const a of artifacts) {
        if (/\.bin$/i.test(a.relativePath)) chipArtifactByPath.set(a.relativePath, a.id);
      }
      let planned = 0;
      let created = 0;
      let skipped = 0;
      const proposals: string[] = [];
      const createdPayloadIds: string[] = []; // Spec 752 L2 — auto-chain targets
      for (const cartridge of cartView.cartridges) {
        const manifestArtifact = artifacts.find((a) => a.id === cartridge.artifactId);
        const manifestDir = manifestArtifact?.relativePath.includes("/") ? manifestArtifact.relativePath.slice(0, manifestArtifact.relativePath.lastIndexOf("/")) : "";
        const ofCart = cartOfArtifact(artifacts, heldCarts, cartridge.artifactId);
        for (const chunk of cartridge.lutChunks ?? []) {
          const key = `${chunk.bank}:${chunk.slot}:${chunk.offsetInBank}:${chunk.length}`;
          const tag = ofCart ? `cart-chunk:${ofCart.cart}:${key}` : `cart-chunk:${key}`;
          planned += 1;
          if (existingTags.has(tag)) {
            skipped += 1;
            continue;
          }
          const chip = cartridge.chips.find((c) => {
            const cs = c.slot ?? "ROML";
            if (chunk.slot === "ROML" && cs !== "ROML") return false;
            if ((chunk.slot === "ROMH" || chunk.slot === "ULTIMAX_ROMH") && cs === "ROML") return false;
            return c.bank === chunk.bank;
          });
          const chipPath = chip?.file ? (manifestDir ? `${manifestDir}/${chip.file}` : chip.file) : undefined;
          const chipArtifactId = chipPath ? chipArtifactByPath.get(chipPath) : undefined;
          const slotBase = chunk.slot === "ROMH"
            ? (cartridge.slotLayout?.isUltimax ? 0xe000 : 0xa000)
            : (chunk.slot === "ULTIMAX_ROMH" ? 0xe000 : 0x8000);
          const sourceAddress = slotBase + chunk.offsetInBank;
          if (!args.dry_run) {
            const chunkEntity = service.saveEntity({
              kind: "payload",
              name: chunk.label ?? `${chunk.lut}.${String(chunk.index).padStart(2, "0")} bank ${chunk.bank} ${chunk.slot}`,
              summary: `${chunk.length} bytes, ${chunk.packer ?? chunk.format ?? "raw"}; origin chip $${sourceAddress.toString(16)}${chunk.destAddress !== undefined ? `; the LUT file lists dest $${chunk.destAddress.toString(16)} (proposal, not recorded)` : ""}`,
              // No address range, no load address, no window: a chunk's destination is the LUT's word, and reading a
              // LUT is the LLM's job. The LUT file's value is shown in the answer as a proposal; the chunk gets an
              // address when the LLM declares one (register_payload / link_payload_to_lut_row).
              mediumSpans: (chunk.spans ?? [{ bank: chunk.bank, offsetInBank: chunk.offsetInBank, length: chunk.length }]).map((s) => ({
                kind: "slot",
                bank: s.bank,
                slot: chunk.slot,
                offsetInBank: s.offsetInBank,
                length: s.length,
                // which cartridge's bank: the extract this chunk table was read from
                mediumRef: cartridge.artifactId,
              })),
              payloadFormat: chunk.format ? (chunk.format as any) : "unknown",
              payloadPacker: chunk.packer,
              payloadSourceArtifactId: chipArtifactId,
              tags: ["cart-chunk", "payload", tag],
            });
            createdPayloadIds.push(chunkEntity.id);
            created += 1;
            if (chunk.destAddress !== undefined) proposals.push(`${chunkEntity.id} → $${chunk.destAddress.toString(16).toUpperCase().padStart(4, "0")}`);
          }
        }
      }
      const lines = [
        `bulk_create_cart_chunk_payloads ${args.dry_run ? "(dry run)" : "complete"}.`,
        `Cartridges scanned: ${cartView.cartridges.length}`,
        `Chunks planned: ${planned}`,
        `Already-payload (skipped): ${skipped}`,
        `Created: ${created}`,
      ];
      if (created > 0) {
        lines.push(
          `These payloads have NO load address: a chunk's destination is read out of the loader's LUT, and that reading is yours, not this tool's.`
          + ` Declare it with register_payload (load_address) or link_payload_to_lut_row (after declare_lut_descriptor); until then they are headerless bytes at no known address.`,
        );
        if (proposals.length > 0) lines.push(`The LUT file lists these destinations (a proposal, nothing was recorded): ${proposals.slice(0, 20).join(", ")}${proposals.length > 20 ? `, +${proposals.length - 20} more` : ""}.`);
      }
      // Spec 752 L2 — auto-disasm + analyse the promoted chunk payloads (those
      // with a known load address). Soft-fail; chunk-level carving + depack is
      // a refinement (the chip blob is the available extract today).
      if (!args.dry_run && createdPayloadIds.length > 0) {
        try {
          const chain = await autoAnalyzeExtractedPayloads(projectRoot, createdPayloadIds, { mode: "quick" });
          lines.push(summarizeAutoChain(chain));
        } catch (chainErr) {
          lines.push(`Auto-disasm skipped: ${chainErr instanceof Error ? chainErr.message : String(chainErr)}`);
        }
      }
      return textContent(lines.join("\n"));
    },
));

  void existsSync; void statSync; void resolve; // tree-shake guard
}
