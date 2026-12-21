import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { projectCartridges } from "../knowledge-graph/cartridge-context.js";
import { cartTokenFromName, describeCartridge, findCartridgeForImage, type RegisterCartridgeResult } from "../knowledge-graph/cartridges.js";
import { sha256OfFile } from "../project-knowledge/cartridge-identity.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runCli } from "../run-cli.js";
import { extractDiskImage, readDiskDirectory } from "../disk-extractor.js";
import { writeDiskSpec784Manifest } from "./disk-spec784-manifest.js";
import { diskSectorAllocation, extractDiskCustomLut, formatOrphanRanges, formatSectorMap, formatSectorOwners, SECTOR_MAP_LEGEND, suggestDiskLutSector } from "../disk-custom-lut.js";
import { ProjectKnowledgeService } from "../project-knowledge/service.js";
import { autoAnalyzeExtractedPayloads, summarizeAutoChain, linkExtractedPayloadFiles } from "../lib/extract-auto-chain.js";
import { safeHandler } from "./safe-handler.js";
import type { ServerToolContext } from "./types.js";

function diskDefaultOutputDir(projectDir: string, imagePath: string): string {
  return join(projectDir, "analysis", "disk", basename(imagePath, extname(imagePath)));
}

// Tier 2 runtime-discipline substrate verdict (docs/runtime-discipline-gate-plan.md).
// Records whether a disk is DOS/KERNAL-readable (standard-gcr) — its payloads are a static
// depack — or a custom-GCR candidate. inspect_disk / extract_disk call this at the
// characterize-medium step so the runtime payload-extraction doors (loader_lens + the
// drive-mechanism trace arm) can refuse a static-depack-as-runtime. `override` records the
// real substrate after an agent READ the drivecode (a 'manual' verdict outranks auto).
// Soft: a failure here never breaks the disk read. Returns a short human note.
function recordDiskSubstrate(
  projectDir: string,
  imageAbs: string,
  manifest: { diskName: string; diskId: string; files: readonly unknown[]; format?: "d64" | "g64" | "d71" | "g71" | "d81" },
  recordedBy: string,
  override?: "standard-gcr" | "custom-gcr" | "weak-bits" | "mixed" | "unknown",
): string | undefined {
  try {
    const svc = new ProjectKnowledgeService(projectDir);
    const key = basename(imageAbs);
    const diskId = manifest.diskId || undefined;
    if (override) {
      const rec = svc.recordSubstrateVerdict(key, {
        substrate: override,
        evidence: `manual override via ${recordedBy} (drivecode read)`,
        source: "manual",
        recordedBy,
        diskId,
        fileCount: manifest.files.length,
      });
      return `${rec.substrate} (manual override)`;
    }
    const dosReadable = manifest.files.length > 0 && manifest.diskName !== "UNTITLED";
    // A D64, D71 or D81 is a sector image: a D64/D71 is standard GCR by construction, a D81 has no
    // GCR at all (MFM), and a data disk without a directory is read by its own loader from those same
    // sectors — a static depack, never a custom-GCR candidate. Only a G64/G71 can carry custom GCR.
    const d81 = manifest.format === "d81";
    const d71 = manifest.format === "d71";
    const sectorImage = manifest.format === "d64" || d71 || d81;
    const standard = dosReadable || sectorImage;
    const rec = svc.recordSubstrateVerdict(key, {
      substrate: standard ? "standard-gcr" : "custom-gcr",
      evidence: dosReadable
        ? `standard DOS directory parsed at ${d81 ? "40/0 (1581 MFM sector image)" : "18/0"} (${manifest.files.length} files)`
        : sectorImage
          ? `${d81 ? "D81 (1581 MFM)" : d71 ? "D71" : "D64"} sector image without a DOS directory: a data disk read by its own loader from standard sectors`
          : `no standard BAM/directory at 18/0 (custom-GCR candidate)`,
      source: "auto",
      recordedBy,
      diskId,
      fileCount: manifest.files.length,
    });
    return standard
      ? `${rec.substrate} — ${dosReadable ? "DOS-readable" : "data disk, standard sectors"} (runtime payload-extraction locked; payloads are a static depack)`
      : `${rec.substrate} — no standard directory (runtime extraction available)`;
  } catch {
    return undefined;
  }
}

function describeRegistered(r: RegisterCartridgeResult): string {
  const how = r.minted ? "new cartridge" : `same cartridge (by ${r.joinedBy})`;
  const unsaid = r.record.roleDeclared ? "" : " Role not declared: say what it is in this project with contract_set cartridges:[{cart,role}] (source | target | other).";
  return `Cartridge ${describeCartridge(r.record)} — ${how}; its banks are crt/${r.record.cart}/<bank> in the graph.${unsaid}`;
}

type CartridgePlan = { ok: true; outAbs: string; cart?: string } | { ok: false; refusal: string };

/**
 * Where an extract of this image goes, and which cartridge it is: the same image (same artifact, same bytes, or the
 * cartridge named) keeps its directory; a directory that holds another image's manifest is never reused — the default
 * moves aside to analysis/extracted-<cartridge>, an explicit one is refused naming whose it is.
 */
function planCartridgeExtract(pd: string, crtAbs: string, outputDir: string | undefined, cart: string | undefined): CartridgePlan {
  const service = new ProjectKnowledgeService(pd);
  const artifacts = service.listArtifacts();
  const image = artifacts.find((a) => a.path === crtAbs);
  const sha = sha256OfFile(crtAbs);
  const carts = projectCartridges(pd);
  const mine = findCartridgeForImage(carts, { id: image?.id ?? "", lineageRoot: image?.lineageRoot }, sha, cart)?.record.cart;
  const holder = (dir: string): { manifestId: string; cart?: string; image?: string } | undefined => {
    const m = artifacts.find((a) => a.role === "crt-manifest" && dirname(a.path) === dir);
    if (!m) return undefined;
    const ofCart = carts.find((c) => c.manifestArtifactIds.includes(m.id) || c.extractDirs.some((d) => resolve(d) === dir));
    return { manifestId: m.id, cart: ofCart?.cart, image: (m.sourceArtifactIds ?? [])[0] };
  };
  const isOurs = (h: NonNullable<ReturnType<typeof holder>>): boolean =>
    (h.cart !== undefined && h.cart === mine) || (image !== undefined && h.image === image.id);
  if (outputDir) {
    const abs = resolve(pd, outputDir);
    const h = holder(abs);
    if (h && !isOurs(h)) {
      return { ok: false, refusal: `extract_crt refused: ${outputDir} already holds the extract of ${h.cart ? `cartridge ${h.cart}` : `another cartridge image (manifest ${h.manifestId})`}, and ${basename(crtAbs)} is ${mine ? `cartridge ${mine}` : "a different image"}. Pick another output_dir (or leave it out: the next free one is analysis/extracted-<cartridge>).` };
    }
    return { ok: true, outAbs: abs, ...(mine ? { cart: mine } : {}) };
  }
  const base = resolve(pd, "analysis", "extracted");
  const h0 = holder(base);
  if (!h0 || isOurs(h0)) return { ok: true, outAbs: base, ...(mine ? { cart: mine } : {}) };
  const stem = mine ?? cartTokenFromName(basename(crtAbs));
  for (let n = 1; n < 100; n += 1) {
    const dir = resolve(pd, "analysis", `extracted-${n === 1 ? stem : `${stem}-${n}`}`);
    const h = holder(dir);
    if (!h || isOurs(h)) return { ok: true, outAbs: dir, ...(mine ? { cart: mine } : {}) };
  }
  return { ok: false, refusal: "extract_crt refused: no free extract directory under analysis/ — pass output_dir." };
}

export function registerMediaTools(server: McpServer, context: ServerToolContext): void {
  server.tool(
    "extract_crt",
    "Parse a cartridge image (.crt, e.g. EasyFlash) and extract per-bank binaries + a manifest. Use to get bytes off a cartridge. Not for disk images (use extract_disk). Inputs: crt path, project dir. Returns: per-bank artifacts + manifest.",
    {
      project_dir: z.string().optional().describe("Project root directory. When omitted, resolved by walking up from crt_path to knowledge/phase-plan.json."),
      crt_path: z.string().describe("Path to the .crt file"),
      output_dir: z.string().optional().describe("Output directory (default: analysis/extracted for the project's first cartridge, analysis/extracted-<cartridge> for every further one). A directory that already holds ANOTHER cartridge's extract is refused, never overwritten."),
      cart: z.string().optional().describe("The cartridge token this image is a version of, when it is a rebuild of a cartridge the project already knows but sits at another path (same path = same cartridge, no need). Default: a first extract of an image mints its token from the file name; a re-extract or an image with the same bytes keeps its token."),
    },
    async ({ project_dir, crt_path, output_dir, cart }) => {
      const pd = context.projectDir({ projectDir: project_dir, fileHint: crt_path }, true);
      const crtAbs = resolve(pd, crt_path);
      // Spec 909: a cartridge is a place of its own, and so is its extract. Which cartridge is this image?
      const placed = planCartridgeExtract(pd, crtAbs, output_dir, cart);
      if (!placed.ok) return { content: [{ type: "text" as const, text: placed.refusal }] };
      const outAbs = placed.outAbs;
      const args = [crtAbs, outAbs];
      const result = await runCli("extract-crt", args, { projectDir: pd });
      if (result.exitCode === 0) {
        const knowledgeRegistration = context.tryRegisterKnowledgeArtifacts(pd, {
          toolName: "extract_crt",
          title: `Extract CRT: ${basename(crtAbs)}`,
          parameters: {
            crt_path,
            output_dir: outAbs,
          },
          inputs: [{
            path: crtAbs,
            kind: "crt",
            scope: "input",
            role: "cartridge-image",
            producedByTool: "extract_crt",
          }],
          outputs: [{
            path: join(outAbs, "manifest.json"),
            kind: "manifest",
            scope: "generated",
            role: "crt-manifest",
            format: "json",
            producedByTool: "extract_crt",
          }],
        });
        if (knowledgeRegistration.outputArtifacts?.[0]) {
          try {
            const knowledgeService = new ProjectKnowledgeService(pd);
            // Spec 909 D2: the cartridge exists (minted here at the first extract of its lineage) before a chip is filed.
            const registered = knowledgeService.registerCartridges({
              manifestIds: [knowledgeRegistration.outputArtifacts[0]],
              ...(cart !== undefined && knowledgeRegistration.inputArtifacts?.[0] ? { named: { imageArtifactId: knowledgeRegistration.inputArtifacts[0], cart } } : {}),
            });
            for (const r of registered) result.stdout = (result.stdout || "CRT extraction complete.") + `\n${describeRegistered(r)}`;
            const imported = knowledgeService.importManifestArtifact(knowledgeRegistration.outputArtifacts[0]);
            result.stdout = (result.stdout || "CRT extraction complete.") + `\nImported manifest knowledge: ${imported.importedEntityCount} entities, ${imported.importedFindingCount} findings, ${imported.importedRelationCount} relations`;
            // Spec 752 L2 — auto-disasm + analyse every extracted payload.
            // (Cart CHUNKS at real load addresses are promoted + analysed by
            // bulk_create_cart_chunk_payloads; this covers the CRT manifest's
            // own chip/bank payloads.) Soft-fail.
            // Register each extracted file as its own artifact + relink the
            // entity so it is a real, analysable (non-internal) payload.
            linkExtractedPayloadFiles(pd, knowledgeRegistration.outputArtifacts[0]);
            try {
              const chain = await autoAnalyzeExtractedPayloads(pd, imported.importedPayloadEntityIds, { mode: "quick" });
              result.stdout += `\n${summarizeAutoChain(chain)}`;
            } catch (chainErr) {
              result.stdout += `\nAuto-disasm skipped: ${chainErr instanceof Error ? chainErr.message : String(chainErr)}`;
            }
          } catch (error) {
            result.stdout = (result.stdout || "CRT extraction complete.") + `\nManifest import skipped: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        if (knowledgeRegistration.runPath) {
          result.stdout = (result.stdout || "CRT extraction complete.") + `\nKnowledge run: ${knowledgeRegistration.runPath}`;
        } else if (knowledgeRegistration.message) {
          // A failed registration goes FIRST. Appended to the tail of a success it
          // reads as a footnote, and the one time it mattered it was read as one.
          result.stdout = knowledgeRegistration.failed
            ? `${knowledgeRegistration.message}\n\n${result.stdout || "CRT extraction complete."}`
            : (result.stdout || "CRT extraction complete.") + `\n${knowledgeRegistration.message}`;
        }
      }
      return context.cliResultToContent(result);
    },
  );

  server.tool(
    "inspect_disk",
    "List the directory of a D64/G64/D71/G71/D81 image WITHOUT extracting. Use for a quick peek at what a disk holds. Not to write files (use extract_disk) or for memory-range facts (use inspect_address_range). Inputs: image path. Returns: file list (name, type, size).",
    {
      project_dir: z.string().optional().describe("Project root directory. When omitted, resolved by walking up from image_path to knowledge/phase-plan.json."),
      image_path: z.string().describe("Path to the .d64, .g64, .d71, .g71 or .d81 image"),
      substrate_override: z.enum(["standard-gcr", "custom-gcr", "weak-bits", "mixed", "unknown"]).optional()
        .describe("Tier 2 runtime-discipline override: record the medium's true substrate after READING the drivecode (docs/runtime-discipline-gate-plan.md). Use when the auto-parse is wrong — e.g. a standard directory but the payload lives in custom-GCR tracks: pass 'custom-gcr' to unlock the loader-lens runtime door. A 'manual' verdict outranks the auto BAM-parse. Omit for a plain read-only peek."),
    },
    async ({ project_dir, image_path, substrate_override }) => {
      try {
        const pd = context.projectDir({ projectDir: project_dir, fileHint: image_path }, true);
        const imageAbs = resolve(pd, image_path);
        const manifest = readDiskDirectory(imageAbs);
        const dosType = manifest.dosType;
        // Tier 2 substrate verdict — characterize-medium records whether the disk is
        // DOS-readable (standard-gcr) or a custom-GCR candidate, so the runtime
        // payload-extraction doors can refuse a static-depack-as-runtime. Soft: never breaks inspect.
        const substrateNote = recordDiskSubstrate(pd, imageAbs, manifest, "inspect_disk", substrate_override);
        const lines = [
          `Image: ${imageAbs}`,
          `Format: ${manifest.format.toUpperCase()}`,
          `Disk: ${manifest.diskName} [${manifest.diskId}]${dosType ? ` DOS ${dosType}` : ""}`,
          ...(substrateNote ? [`Substrate: ${substrateNote}`] : []),
          ...(manifest.noDos ? [`DOS directory: none (${manifest.noDos}). A data disk: its blocks are read by the game's own loader — extract_disk_custom_lut, disk_sector_allocation.`] : []),
          "",
          ...manifest.files.map((file) =>
            `${String(file.index + 1).padStart(2, "0")}. ${file.name} (${file.type}) - ${file.sizeSectors} blocks @ ${file.track}/${file.sector}`,
          ),
          ...(manifest.blocksFree !== undefined ? [`${manifest.blocksFree} blocks free.`] : []),
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (error) {
        return context.cliResultToContent({
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          exitCode: 1,
        });
      }
    },
  );

  server.tool(
    "extract_disk",
    "Extract files from a D64/G64/D71/G71/D81 image into the project and write manifest.json. Use to get bytes off a disk image. Not for cartridges (use extract_crt) or to just peek the directory (use inspect_disk). Inputs: image path, project dir. Returns: extracted files + manifest.",
    {
      project_dir: z.string().optional().describe("Project root directory. When omitted, resolved by walking up from image_path to knowledge/phase-plan.json."),
      image_path: z.string().describe("Path to the .d64, .g64, .d71, .g71 or .d81 image"),
      output_dir: z.string().optional().describe("Output directory (default: analysis/disk/<image-name>)"),
    },
    async ({ project_dir, image_path, output_dir }) => {
      try {
        const pd = context.projectDir({ projectDir: project_dir, fileHint: image_path }, true);
        const imageAbs = resolve(pd, image_path);
        const outAbs = output_dir
          ? resolve(pd, output_dir)
          : diskDefaultOutputDir(pd, imageAbs);
        const manifest = extractDiskImage(imageAbs, outAbs);
        // Tier 2 substrate verdict (docs/runtime-discipline-gate-plan.md) — same as inspect_disk.
        const substrateNote = recordDiskSubstrate(pd, imageAbs, manifest, "extract_disk");
        // Emit an extraction manifest for the stock-DOS layer alongside
        // the legacy manifest, so validate_extraction can diff the DOS files against the
        // loader-lens read-set and they carry an explicit kernal-directory LoaderModel.
        // Soft: a failure here never breaks the extraction.
        let spec784Path: string | undefined;
        try {
          const s784 = writeDiskSpec784Manifest(manifest, pd);
          spec784Path = s784?.path;
        } catch { /* soft — legacy manifest + entity import still land */ }
        const knowledgeRegistration = context.tryRegisterKnowledgeArtifacts(pd, {
          toolName: "extract_disk",
          title: `Extract disk: ${basename(imageAbs)}`,
          parameters: {
            image_path,
            output_dir: outAbs,
            format: manifest.format,
          },
          inputs: [{
            path: imageAbs,
            kind: manifest.format,
            scope: "input",
            role: "disk-image",
            producedByTool: "extract_disk",
          }],
          outputs: [{
            path: manifest.manifestPath,
            kind: "manifest",
            scope: "generated",
            role: "disk-manifest",
            format: "json",
            producedByTool: "extract_disk",
          }],
        });
        const lines = [
          `Extraction complete.`,
          `Image: ${imageAbs}`,
          `Format: ${manifest.format.toUpperCase()}`,
          `Disk: ${manifest.diskName} [${manifest.diskId}]`,
          ...(substrateNote ? [`Substrate: ${substrateNote}`] : []),
          `Output: ${manifest.outputDir}`,
          `Manifest: ${manifest.manifestPath}`,
          ...(spec784Path ? [`Extraction manifest: ${spec784Path} (register_payloads_from_manifest / validate_extraction ready)`] : []),
          `Knowledge written to: ${join(pd, "knowledge")}`,
          "",
          ...manifest.files.map((file) => {
            const loadAddress = file.loadAddress === undefined
              ? ""
              : ` load=$${file.loadAddress.toString(16).toUpperCase().padStart(4, "0")}`;
            const chain = file.chainStatus && file.chainStatus !== "complete" ? `  [chain: ${file.chainStatus}]` : "";
            return `${String(file.index + 1).padStart(2, "0")}. ${file.relativePath} (${file.type}) - ${file.sizeBytes} bytes${loadAddress}${chain}`;
          }),
        ];
        // A file whose block chain did not terminate cleanly has FEWER sectors and FEWER
        // bytes than it occupies — both the blob and the manifest spans stop at the same
        // broken link, so nothing downstream can tell. Say it here, once, per file.
        const brokenChains = manifest.files.filter((f) => f.chainStatus !== undefined && f.chainStatus !== "complete");
        if (brokenChains.length > 0) {
          lines.push("", `${brokenChains.length} of ${manifest.files.length} file(s) have an INCOMPLETE block chain — their extracted bytes and their manifest spans are a reachable prefix, not the file:`);
          for (const f of brokenChains) lines.push(`  ${f.name || f.relativePath}: ${f.chainNote ?? f.chainStatus}`);
        }
        if (knowledgeRegistration.outputArtifacts?.[0]) {
          try {
            const knowledgeService = new ProjectKnowledgeService(pd);
            const imported = knowledgeService.importManifestArtifact(knowledgeRegistration.outputArtifacts[0]);
            lines.push("", `Imported manifest knowledge: ${imported.importedEntityCount} entities, ${imported.importedFindingCount} findings, ${imported.importedRelationCount} relations`);
            // Spec 832 D2 (b): a row the importer refused is reported, not swallowed.
            for (const row of imported.skippedRows) lines.push(`  skipped row #${row.index} "${row.name}": ${row.reason}`);
            // Spec 752 L2 — register each extracted file as its own artifact +
            // relink the entity (so it is a real, analysable non-internal
            // payload), then auto-disasm + analyse every extracted payload.
            // Soft-fail: a failure here never breaks the extraction itself.
            linkExtractedPayloadFiles(pd, knowledgeRegistration.outputArtifacts[0]);
            try {
              const chain = await autoAnalyzeExtractedPayloads(pd, imported.importedPayloadEntityIds, { mode: "quick" });
              lines.push(summarizeAutoChain(chain));
            } catch (chainErr) {
              lines.push(`Auto-disasm skipped: ${chainErr instanceof Error ? chainErr.message : String(chainErr)}`);
            }
          } catch (error) {
            lines.push("", `Manifest import skipped: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (knowledgeRegistration.runPath) {
          lines.push("", `Knowledge run: ${knowledgeRegistration.runPath}`);
        } else if (knowledgeRegistration.failed && knowledgeRegistration.message) {
          lines.unshift(knowledgeRegistration.message, "");
        } else if (knowledgeRegistration.message) {
          lines.push("", knowledgeRegistration.message);
        }
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (error) {
        return context.cliResultToContent({
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          exitCode: 1,
        });
      }
    },
  );

  server.tool(
    "extract_disk_custom_lut",
    "Use when a disk stores its real payloads in a fixed-stride non-DOS LUT sector rather than the standard directory — extracts one file per LUT entry and merges them with origin=custom into manifest.json. Not for standard DOS disks (use extract_disk) or when you do not yet know the LUT location (use suggest_disk_lut_sector first). Inputs: absolute or project-relative disk image path, lut_track, lut_sector, payload_format, and optional stride/count/sentinel. Writes payload files + manifest.json in the project analysis folder.",
    {
      project_dir: z.string().optional(),
      image_path: z.string(),
      lut_track: z.number().int().min(1).max(40),
      lut_sector: z.number().int().min(0).max(40),
      entry_offset: z.number().int().min(0).optional(),
      entry_stride: z.number().int().min(2).optional(),
      entry_count: z.number().int().min(1).max(256).optional(),
      payload_format: z.enum(["ts_size_load", "ts_load_size", "chained", "raw"]),
      sentinel_payload: z.string().optional().describe("Hex of the empty/deleted slot marker (e.g. \"fefc0000\")."),
      output_dir: z.string().optional(),
      raw_default_size: z.number().int().min(1).optional(),
    },
    safeHandler("extract_disk_custom_lut", async (args) => {
      const pd = context.projectDir({ projectDir: args.project_dir, fileHint: args.image_path }, true);
      const slotGate = await (await import("../slots/gate.js")).checkSlotGate("extract_disk_custom_lut", pd);
      if (!slotGate.allowed) return { content: [{ type: "text" as const, text: slotGate.refusal! }] };
      const imageAbs = resolve(pd, args.image_path);
      const outAbs = args.output_dir ? resolve(pd, args.output_dir) : diskDefaultOutputDir(pd, imageAbs);
      const result = extractDiskCustomLut({
        imagePath: imageAbs,
        lutTrack: args.lut_track,
        lutSector: args.lut_sector,
        entryOffset: args.entry_offset,
        entryStride: args.entry_stride,
        entryCount: args.entry_count,
        payloadFormat: args.payload_format,
        sentinelPayload: args.sentinel_payload,
        outputDir: outAbs,
        rawDefaultSize: args.raw_default_size,
      });
      const lines: string[] = [];
      lines.push(`Custom-LUT extraction complete.`);
      lines.push(`Image: ${imageAbs}`);
      lines.push(`LUT: T${result.lutTrack}/S${result.lutSector} format=${result.payloadFormat}`);
      lines.push(`Output: ${outAbs}`);
      lines.push(`Manifest: ${result.manifestPath}`);
      lines.push(`Entries scanned: ${result.entries.length}`);
      lines.push(`Files added (origin=custom): ${result.filesAdded.length}`);
      for (const file of result.filesAdded.slice(0, 20)) {
        lines.push(`- ${file.relativePath} (${file.sizeBytes} B)${file.loadAddress !== undefined ? ` load=$${file.loadAddress.toString(16).toUpperCase().padStart(4, "0")}` : ""}`);
      }
      const reg = context.tryRegisterKnowledgeArtifacts(pd, {
        toolName: "extract_disk_custom_lut",
        title: `Custom-LUT extract: ${basename(imageAbs)} T${result.lutTrack}S${result.lutSector}`,
        parameters: {
          image_path: args.image_path,
          lut_track: args.lut_track,
          lut_sector: args.lut_sector,
          payload_format: args.payload_format,
        },
        inputs: [{ path: imageAbs, kind: /\.d81$/i.test(imageAbs) ? "d81" : /\.d71$/i.test(imageAbs) ? "d71" : /\.g71$/i.test(imageAbs) ? "g71" : /\.g64$/i.test(imageAbs) ? "g64" : "d64", scope: "input", role: "disk-image", producedByTool: "extract_disk_custom_lut" } as never],
        outputs: [{ path: result.manifestPath, kind: "manifest", scope: "generated", role: "disk-manifest", format: "json", producedByTool: "extract_disk_custom_lut" } as never],
      });
      if (reg.runPath) lines.push(`Knowledge run: ${reg.runPath}`);
      else if (reg.failed && reg.message) lines.unshift(reg.message, "");
      // Spec 752 — custom-LUT extraction previously never imported the manifest,
      // so its payloads never became entities and L2 silently no-op'd on the
      // exact custom-loader scenario it is most needed for. Import now, then
      // auto-disasm + analyse each extracted payload.
      if (reg.outputArtifacts?.[0]) {
        try {
          const knowledgeService = new ProjectKnowledgeService(pd);
          const imported = knowledgeService.importManifestArtifact(reg.outputArtifacts[0]);
          lines.push(`Imported manifest knowledge: ${imported.importedEntityCount} entities, ${imported.importedFindingCount} findings, ${imported.importedRelationCount} relations`);
          for (const row of imported.skippedRows) lines.push(`  skipped row #${row.index} "${row.name}": ${row.reason}`);
          linkExtractedPayloadFiles(pd, reg.outputArtifacts[0]);
          try {
            const chain = await autoAnalyzeExtractedPayloads(pd, imported.importedPayloadEntityIds, { mode: "quick" });
            lines.push(summarizeAutoChain(chain));
          } catch (chainErr) {
            lines.push(`Auto-disasm skipped: ${chainErr instanceof Error ? chainErr.message : String(chainErr)}`);
          }
        } catch (error) {
          lines.push(`Manifest import skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    }),
  );

  server.tool(
    "disk_sector_allocation",
    "Report per-track/sector ownership for an extracted disk — system (header/BAM/dir), kernal file, custom file, unclaimed zero-filled padding, orphan data (unexplained bytes, never free) — and flag overlaps. Works on D64/G64 (35 tracks), D71/G71 (70 tracks, both sides) and D81 (80 x 40). Use to understand a disk's layout or find hidden/orphan data. Not for the file list (use inspect_disk) or extraction (use extract_disk). Inputs: extracted manifest. Returns: T/S ownership map + overlaps.",
    {
      project_dir: z.string().optional(),
      image_path: z.string(),
      manifest_path: z.string().optional().describe("Manifest path (defaults to <output_dir>/manifest.json under the standard analysis/disk/<image-name> location)."),
      map_path: z.string().optional().describe("Where to write the full per-sector map as JSON. Defaults to sector-allocation.json beside the manifest. The answer always names the file it wrote."),
      show_owners: z.boolean().optional().describe("Also list every owner with the T/S cells it holds. Off by default — the map above already shows the shape, and a 245-file disk makes a long list."),
    },
    safeHandler("disk_sector_allocation", async (args) => {
      const pd = context.projectDir({ projectDir: args.project_dir, fileHint: args.image_path }, false);
      const imageAbs = resolve(pd, args.image_path);
      const manifestAbs = args.manifest_path
        ? resolve(pd, args.manifest_path)
        : join(diskDefaultOutputDir(pd, imageAbs), "manifest.json");
      const result = diskSectorAllocation(imageAbs, manifestAbs);
      const lines: string[] = [];
      lines.push(`Sector allocation for ${result.imagePath}`);
      lines.push(`Disk: ${result.diskName ?? "(unknown)"} [${result.diskId ?? "??"}]`);
      lines.push(`Total sectors: ${result.totalSectors} on ${result.tracks} tracks`);
      lines.push(`Unclaimed: ${result.unclaimedCount} — ${result.orphanCount} hold bytes no directory entry or system sector explains (unexplained data, role orphan_data), ${result.unclaimedCount - result.orphanCount} are zero-filled`);
      lines.push(`Overlaps: ${result.overlapsCount}`);
      if (!result.imageRead) {
        lines.push(`NOTE: the image could not be parsed, so an unclaimed sector could not be told from an empty one — every one of them reads as padding.`);
      }
      if (result.ignored.length > 0) {
        lines.push(``);
        lines.push(`## Not counted as claimants (${result.ignored.length})`);
        for (const entry of result.ignored.slice(0, 16)) {
          lines.push(`- "${entry.name}" ${entry.type}, 0 blocks, starts T${entry.track}/S${entry.sector}, chain walked ${entry.chainLength} sectors — ${entry.reason}`);
        }
        if (result.ignored.length > 16) lines.push(`  … and ${result.ignored.length - 16} more of the same shape.`);
      }
      lines.push(``);
      lines.push(`## Map — one character per sector, sector 0 leftmost`);
      lines.push(SECTOR_MAP_LEGEND);
      lines.push(...formatSectorMap(result));
      const orphanRuns = formatOrphanRanges(result);
      if (orphanRuns.length > 0) {
        lines.push(``);
        lines.push(`## Unexplained data (${result.orphanCount} sectors in ${orphanRuns.length} ${orphanRuns.length === 1 ? "range" : "ranges"})`);
        lines.push(...orphanRuns.slice(0, 40));
        if (orphanRuns.length > 40) lines.push(`  … and ${orphanRuns.length - 40} more ranges — the written map has every sector.`);
      }
      const overlaps = result.ownership.filter((slot) => slot.overlaps && slot.overlaps.length > 0);
      if (overlaps.length > 0) {
        lines.push(``);
        lines.push(`## Overlaps`);
        for (const slot of overlaps.slice(0, 32)) {
          lines.push(`- T${slot.track}/S${slot.sector} owner=${slot.owner} role=${slot.role} overlaps=${slot.overlaps?.join(", ")}`);
        }
        if (overlaps.length > 32) lines.push(`  … and ${overlaps.length - 32} more — the written map below has all of them.`);
      }
      if (args.show_owners) {
        const owners = formatSectorOwners(result);
        lines.push(``);
        lines.push(`## Owners (${owners.length})`);
        lines.push(...owners);
      }
      // The full map, on disk, because a grid answers "what shape is this disk" and a
      // cartography answers "who owns T17/S6" — and the second is what the next tool
      // reads. Before this the per-sector ownership existed only inside the process.
      const mapAbs = args.map_path ? resolve(pd, args.map_path) : join(dirname(manifestAbs), "sector-allocation.json");
      mkdirSync(dirname(mapAbs), { recursive: true });
      writeFileSync(mapAbs, `${JSON.stringify({
        imagePath: result.imagePath,
        diskName: result.diskName,
        diskId: result.diskId,
        totals: {
          totalSectors: result.totalSectors,
          unclaimedCount: result.unclaimedCount,
          orphanCount: result.orphanCount,
          overlapsCount: result.overlapsCount,
        },
        ignored: result.ignored,
        ownership: result.ownership,
      }, null, 2)}\n`);
      lines.push(``);
      lines.push(`Full per-sector map written to ${mapAbs} (${result.ownership.length} rows, one per sector).`);
      lines.push("```json");
      lines.push(JSON.stringify({
        totals: {
          totalSectors: result.totalSectors,
          unclaimedCount: result.unclaimedCount,
          orphanCount: result.orphanCount,
          overlapsCount: result.overlapsCount,
          ignoredClaimants: result.ignored.length,
        },
        mapPath: mapAbs,
      }, null, 2));
      lines.push("```");
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    }),
  );

  server.tool(
    "suggest_disk_lut_sector",
    "Use to heuristically scan every sector of a disk image and rank candidates by how plausibly they serve as a fixed-stride loader LUT — run this first when you do not yet know which sector a custom loader reads its file table from. Not for DOS-directory inspection (use inspect_disk) or for extracting payloads once you know the LUT location (use extract_disk_custom_lut). Inputs: absolute or project-relative disk image path (.d64, .g64, .d71, .g71 or .d81). Returns: ranked candidate list; does not write any artifact.",
    {
      project_dir: z.string().optional(),
      image_path: z.string(),
    },
    safeHandler("suggest_disk_lut_sector", async (args) => {
      const pd = context.projectDir({ projectDir: args.project_dir, fileHint: args.image_path }, false);
      const imageAbs = resolve(pd, args.image_path);
      const candidates = suggestDiskLutSector(imageAbs);
      const lines: string[] = [];
      lines.push(`LUT sector candidates for ${imageAbs} (top ${candidates.length}):`);
      for (const candidate of candidates) {
        lines.push(`- T${candidate.track}/S${candidate.sector} stride=${candidate.stride} count=${candidate.count} confidence=${candidate.confidence.toFixed(2)}`);
        for (const reason of candidate.reasons) lines.push(`  · ${reason}`);
      }
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    }),
  );
}
