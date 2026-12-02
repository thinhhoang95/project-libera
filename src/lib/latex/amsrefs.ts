import { readGroup, TEX_GROUPS } from "../macros/core";

/* amsrefs' bibliography (the AMS classes' `\begin{bibdiv}\begin{biblist}\bib{key}{article}{author={…}, title={…}, …}\end{biblist}
 * \end{bibdiv}`, math.KT 2611.08266): read for the Visual mode's entries and for the citations that name them. Pure text
 * reading: no editor state. */

export type AmsrefsField = [name: string, value: string];
export type AmsrefsEntry = {
  key: string;
  type: string;
  fields: AmsrefsField[];
  /** Where `\bib` starts, where its `{key}{type}` head ends, and where the field group `{…}` starts and ends (braces included). */
  start: number;
  headEnd: number;
  bodyFrom: number;
  end: number;
};

/** The fields in the body of a `\bib` entry (`author={A, B}, title={…}, year=2001,`); null when it is not understood. */
export function readAmsrefsFields(body: string): AmsrefsField[] | null {
  const fields: AmsrefsField[] = [];
  let i = 0;
  for (;;) {
    for (;;) {
      while (/[\s,]/.test(body[i] ?? "")) i++;
      if (body[i] !== "%") break;
      const end = body.indexOf("\n", i);
      i = end < 0 ? body.length : end + 1;
    }
    if (i >= body.length) return fields;
    const name = /^[A-Za-z]+/.exec(body.slice(i, i + 40));
    if (!name) return null;
    i += name[0].length;
    while (/\s/.test(body[i] ?? "")) i++;
    if (body[i] !== "=") return null;
    i++;
    while (/\s/.test(body[i] ?? "")) i++;
    if (body[i] === "{") {
      const group = readGroup(body, i, TEX_GROUPS);
      if (!group) return null;
      fields.push([name[0].toLowerCase(), group.content.trim()]);
      i = group.end;
    } else {
      const bare = /^[^\s,{}%]+/.exec(body.slice(i));
      if (!bare) return null;
      fields.push([name[0].toLowerCase(), bare[0]]);
      i += bare[0].length;
    }
  }
}

/** The `\bib{key}{type}{fields}` that starts at `at` in `text`; null when it is not one, or its groups do not close. */
export function readAmsrefsEntryAt(text: string, at: number): AmsrefsEntry | null {
  const command = /^\\bib(?![A-Za-z@])/.exec(text.slice(at, at + 10));
  if (!command) return null;
  let i = at + command[0].length;
  const groups: Array<{ content: string; from: number; end: number }> = [];
  for (let n = 0; n < 3; n++) {
    while (/\s/.test(text[i] ?? "")) i++;
    const group = text[i] === "{" ? readGroup(text, i, TEX_GROUPS) : null;
    if (!group) return null;
    groups.push({ content: group.content, from: i, end: group.end });
    i = group.end;
  }
  const fields = readAmsrefsFields(groups[2].content);
  if (!fields) return null;
  return { key: groups[0].content.trim(), type: groups[1].content.trim().toLowerCase(), fields, start: at, headEnd: groups[1].end, bodyFrom: groups[2].from, end: groups[2].end };
}

/** Every `\bib` entry of the text of a `biblist` (comments are skipped), in order. */
export function readAmsrefsEntries(text: string): AmsrefsEntry[] {
  const found: AmsrefsEntry[] = [];
  for (const match of text.matchAll(/\\bib(?![A-Za-z@])/g)) {
    const at = match.index ?? 0;
    const lineStart = text.lastIndexOf("\n", at) + 1;
    if (/(^|[^\\])%/.test(text.slice(lineStart, at))) continue;
    const entry = readAmsrefsEntryAt(text, at);
    if (entry) found.push(entry);
  }
  return found;
}

/** `Last, First` as `First Last`; a name without a comma, or with several (`Last, First, Jr.`), as it is. */
export function amsrefsPersonName(name: string) {
  const parts = name.split(",").map((part) => part.trim());
  return parts.length === 2 && parts[0] && parts[1] ? `${parts[1]} ${parts[0]}` : name.trim();
}

/** A person's family name: the part before the comma, or the last word. */
export function amsrefsFamilyName(name: string) {
  const comma = name.indexOf(",");
  if (comma > 0) return name.slice(0, comma).trim();
  const words = name.trim().split(/\s+/);
  return words[words.length - 1] ?? name;
}

/** The first four-digit year of a `date` or `year` field. */
export function amsrefsYear(fields: readonly AmsrefsField[]) {
  const value = fields.find(([name]) => name === "date" || name === "year")?.[1];
  return value ? /\d{4}/.exec(value)?.[0] : undefined;
}

const FIELD_NAMES = new Set([
  "author", "editor", "translator", "title", "subtitle", "journal", "booktitle", "series", "volume", "number", "pages", "date", "year", "publisher", "address",
  "edition", "note", "review", "issn", "isbn", "doi", "eprint", "url", "organization", "school", "institution", "type", "language", "part", "label", "status",
  "xref", "book", "conference", "place", "month", "reprint", "translation", "booktitle", "contribution", "copyright",
]);

const escapeText = (value: string) => value.replace(/(?<!\\)([&%#_])/g, "\\$1");

/**
 * An entry as the LaTeX it prints, roughly as amsrefs' standard style sets it: the authors, the title in italics, the journal with
 * its volume and year, the number and pages, then the review number ("MR 1866670"). Null when a field is not one it knows.
 */
export function amsrefsEntryLatex(entry: Pick<AmsrefsEntry, "type" | "fields">): string | null {
  const { fields, type } = entry;
  if (fields.some(([name]) => !FIELD_NAMES.has(name))) return null;
  const all = (name: string) => fields.filter(([field]) => field === name).map(([, value]) => value);
  const one = (name: string) => all(name)[0];
  const list = (names: string[], suffix = "") => {
    const text = names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
    return text ? text + suffix : "";
  };
  const people = (field: string, suffix = "") => list(all(field).map(amsrefsPersonName), suffix);
  const parts: string[] = [];
  const authors = people("author");
  const editors = people("editor", all("editor").length > 1 ? " (eds.)" : " (ed.)");
  if (authors) parts.push(authors);
  else if (editors) parts.push(editors);
  const title = one("title");
  if (title) parts.push(`\\textit{${title}${one("subtitle") ? `: ${one("subtitle")}` : ""}}`);
  const year = amsrefsYear(fields);
  const journal = one("journal");
  const article = type === "article" && !!journal;
  if (journal) {
    let venue = journal;
    if (one("volume")) venue += ` ${one("volume")}`;
    if (year) venue += ` (${year})`;
    parts.push(venue);
  } else {
    if (one("booktitle")) parts.push(`in \\textit{${one("booktitle")}}${authors && editors ? `, ${editors}` : ""}`);
    if (one("series")) parts.push(one("series")! + (one("volume") ? ` ${one("volume")}` : ""));
    else if (one("volume")) parts.push(`vol. ${one("volume")}`);
    if (one("edition")) parts.push(`${one("edition")} ed.`);
    for (const field of ["organization", "school", "institution", "publisher", "address"]) if (one(field)) parts.push(one(field)!);
    if (year) parts.push(year);
  }
  if (one("number")) parts.push(`no. ${one("number")}`);
  if (one("pages")) parts.push(article ? one("pages")! : `pp. ${one("pages")}`);
  if (one("note")) parts.push(one("note")!);
  const doi = one("doi");
  if (doi) parts.push(`\\href{https://doi.org/${doi}}{doi:${escapeText(doi)}}`);
  const eprint = one("eprint");
  if (eprint) parts.push(escapeText(eprint));
  const url = one("url");
  if (url) parts.push(`\\url{${url}}`);
  if (!parts.length) return null;
  let text = `${parts.join(", ")}.`;
  // `review={\MR{1866670}}`: "MR 1866670" (with `msc-links`, a link to MathSciNet).
  const review = one("review");
  if (review) {
    const printed = review.replace(/\\MR\s*\{([^{}]*)\}/g, "MR $1").replace(/\\MRhref\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, "$1").trim();
    text += ` ${printed}`;
  }
  return text;
}
