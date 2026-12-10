#!/usr/bin/env node
/*
 * Czytnik kodu z projektu DIADesigner 1.14 (AS): .diade -> pliki .st
 *
 *   node tools/diade_to_st.js <projekt.diade | zrzut.xml> <katalog_wyjsciowy> [--xml=zrzut.xml]
 *
 * Projekt .diade jest zaszyfrowany (AES), wiec kod czytamy tak samo jak DIADesigner:
 * DiaHost (bridge/host/DiaHost.cs) laduje projekt w prawdziwym DIADesignerze w tle i zapisuje
 * ProgrammingProject.GetXml() - pelny XML PLCopen (typy, POU z kodem ST, tabele zmiennych, zadania).
 * Ten skrypt zamienia ten XML na pliki w ukladzie zgodnym z st_to_export:
 *   <Typ>.st (TYPE), <Pou>.st (PROGRAM / FUNCTION_BLOCK / FUNCTION), <Arkusz>.st (VAR_GLOBAL,
 *   adres w pierwszym komentarzu linii: (* M0 - opis *)), _task.txt (kolejnosc programow w zadaniu).
 * Mozna podac gotowy zrzut .xml zamiast .diade (bez uruchamiania hosta).
 * Nie wymaga zamkniecia DIADesignera (tylko odczyt).
 */
const fs = require("fs");
const path = require("path");
const { XMLParser } = require("fast-xml-parser");

const ARR = new Set(["dataType", "pou", "variable", "globalVars", "task", "pouInstance", "value", "dimension",
  "localVars", "inputVars", "outputVars", "inOutVars", "tempVars", "externalVars", "globalVarsLocal"]);

function parse(xml) {
  return new XMLParser({
    ignoreAttributes: false, attributeNamePrefix: "@", cdataPropName: "#cdata", trimValues: false,
    parseTagValue: false, parseAttributeValue: false, isArray: (name) => ARR.has(name)
  }).parse(xml);
}

const txt = (n) => (n == null ? "" : typeof n === "string" ? n : n["#cdata"] != null ? String(n["#cdata"]) : n["#text"] != null ? String(n["#text"]) : "");
const crlf = (s) => s.replace(/\r?\n/g, "\r\n");

function typeStr(t) {
  if (!t || typeof t !== "object") return "?";
  for (const [k, v] of Object.entries(t)) {
    if (k.startsWith("@") || k === "#text") continue;
    if (k === "derived") return v["@name"];
    if (k === "array") {
      const dims = (v.dimension || []).map((d) => `${d["@lower"]}..${d["@upper"]}`).join(", ");
      return `ARRAY[${dims}] OF ${typeStr(v.baseType)}`;
    }
    if (k === "string" || k === "wstring") {
      const len = v && v["@length"];
      return k.toUpperCase() + (len ? `[${len}]` : "");
    }
    if (k === "pointer") return `POINTER TO ${typeStr(v.baseType)}`;
    return k;
  }
  return "?";
}

function initStr(iv) {
  if (!iv || typeof iv !== "object") return "";
  const sv = iv.simpleValue;
  if (sv && sv["@value"] != null && sv["@value"] !== "") return ` := ${sv["@value"]}`;
  return "";
}

function varLine(v, withAddr, pad) {
  const name = v["@name"];
  const decl = `${typeStr(v.type)}${initStr(v.initialValue)};`;
  const doc = txt(v.documentation).trim();
  const addr = withAddr ? (v["@address"] || "") : "";
  const parts = [addr, doc].filter(Boolean).join(" - ");
  return `    ${name.padEnd(pad)} : ${decl}${parts ? ` (* ${parts} *)` : ""}`;
}

function scopeOf(v) {
  const s = v.scope || {};
  for (const k of Object.keys(s)) if (!k.startsWith("@")) return k;
  return "VAR";
}

function genDataType(dt) {
  const code = txt(dt.codeSection);
  if (code.trim()) return code;
  const name = dt["@name"], bt = dt.baseType || {};
  if (bt.enum) {
    const vals = (bt.enum.values && bt.enum.values.value) || [];
    return `TYPE ${name} :\n(\n${vals.map((x, i) => `    ${x["@name"]} := ${x["@value"]}${i < vals.length - 1 ? "," : ""}`).join("\n")}\n);\nEND_TYPE\n`;
  }
  if (bt.struct) {
    const vs = bt.struct.variable || [];
    const pad = Math.max(0, ...vs.map((v) => v["@name"].length));
    return `TYPE ${name} :\nSTRUCT\n${vs.map((v) => varLine(v, false, pad)).join("\n")}\nEND_STRUCT\nEND_TYPE\n`;
  }
  return `TYPE ${name} : ${typeStr(bt)};\nEND_TYPE\n`;
}

const SECTION = { VAR_INPUT: "VAR_INPUT", VAR_OUTPUT: "VAR_OUTPUT", VAR_IN_OUT: "VAR_IN_OUT", VAR: "VAR", VAR_TEMP: "VAR_TEMP", VAR_EXTERNAL: "VAR_EXTERNAL" };
const ORDER = ["VAR_INPUT", "VAR_OUTPUT", "VAR_IN_OUT", "VAR", "VAR_TEMP", "VAR_EXTERNAL"];

function genPou(p) {
  const name = p["@name"], kind = p["@pouType"];
  const head = kind === "functionBlock" ? `FUNCTION_BLOCK ${name}` : kind === "function" ? `FUNCTION ${name} : ${typeStr(p.interface && p.interface.returnType)}` : `PROGRAM ${name}`;
  const groups = {};
  const itf = (p.interface && typeof p.interface === "object") ? p.interface : {};
  for (const [k, list] of Object.entries(itf)) {
    if (!Array.isArray(list)) continue;
    for (const block of list) for (const v of (block.variable || [])) {
      const sc = SECTION[scopeOf(v)] || "VAR";
      (groups[sc] = groups[sc] || []).push(v);
    }
  }
  let out = head + "\n";
  const all = Object.values(groups).flat();
  const pad = Math.max(0, ...all.map((v) => v["@name"].length));
  const secs = ORDER.filter((s) => groups[s]);
  if (!secs.length) out += "VAR\nEND_VAR\n";
  for (const s of secs) out += `${s}\n${groups[s].map((v) => varLine(v, false, pad)).join("\n")}\nEND_VAR\n`;
  const body = p.body || {};
  let code = "";
  if (body.ST != null) code = txt(body.ST);
  else code = `(* tresc w jezyku ${Object.keys(body).filter((k) => !k.startsWith("@")).join(",") || "?"} - nieobslugiwany przez czytnik *)\n`;
  return out + "\n" + code.replace(/\s+$/, "") + "\n";
}

function genGvl(g) {
  const vs = g.variable || [];
  const pad = Math.max(0, ...vs.map((v) => v["@name"].length));
  return `VAR_GLOBAL\n${vs.map((v) => varLine(v, true, pad)).join("\n")}\nEND_VAR\n`;
}

function findAll(node, key, acc = []) {
  if (!node || typeof node !== "object") return acc;
  for (const [k, v] of Object.entries(node)) {
    if (k === key) (Array.isArray(v) ? v : [v]).forEach((x) => acc.push(x));
    else if (typeof v === "object") findAll(v, key, acc);
  }
  return acc;
}

async function dumpXml(diade, xmlOut) {
  const root = path.resolve(__dirname, "..");
  const { configWithDefaults } = require(path.join(root, "dist14", "interop.js"));
  const { runHost } = require(path.join(root, "dist14", "host.js"));
  const r = await runHost(configWithDefaults({}), path.resolve(diade), { action: "inspect", dumpXml: path.resolve(xmlOut) }, 600);
  if (!r.ok || !fs.existsSync(xmlOut)) throw new Error(`DiaHost: ${r.error || "brak zrzutu XML"} ${r.dialogs || ""}`);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = Object.fromEntries(args.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
  const [src, outDir] = args.filter((a) => !a.startsWith("--"));
  if (!src || !outDir) {
    console.error("uzycie: node tools/diade_to_st.js <projekt.diade|zrzut.xml> <katalog_wyjsciowy> [--xml=zrzut.xml]");
    process.exit(2);
  }
  let xmlPath = src;
  if (/\.diade$/i.test(src)) {
    xmlPath = opt.xml ? path.resolve(opt.xml) : path.join(path.resolve(outDir), "_project.xml");
    fs.mkdirSync(path.dirname(xmlPath), { recursive: true });
    await dumpXml(src, xmlPath);
  }
  const doc = parse(fs.readFileSync(xmlPath, "utf8")).project;
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  const put = (n, s) => { fs.writeFileSync(path.join(outDir, n + ".st"), crlf(s), "utf8"); written.push(n); };

  for (const dt of (doc.types.dataTypes && doc.types.dataTypes.dataType) || []) put(dt["@name"], genDataType(dt));
  for (const p of (doc.types.pous && doc.types.pous.pou) || []) put(p["@name"], genPou(p));
  const skip = new Set(["CANopen_Tag_Table", "C_Tag_Table"]);
  for (const g of findAll(doc.instances, "globalVars")) {
    const n = g["@name"];
    if (skip.has(n) || !(g.variable && g.variable.length)) continue;
    put(n, genGvl(g));
  }
  const tasks = findAll(doc.instances, "task").filter((t) => (t.pouInstance || []).length).map((t) => `${t["@name"]}: ${(t.pouInstance || []).map((i) => i["@typeName"]).join(", ")}`);
  fs.writeFileSync(path.join(outDir, "_task.txt"), tasks.join("\r\n") + "\r\n", "utf8");
  console.log(JSON.stringify({ ok: true, xml: xmlPath, outDir: path.resolve(outDir), files: written.length, objects: written, tasks }, null, 1));
}

main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
