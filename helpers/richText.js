// Texto enriquecido de la descripción del presupuesto (PLAN_ANTICIPO_ACTUALIZACION.md etapa 2, FLOWS.md §110).
//
// Se guarda HTML SANEADO con una lista blanca mínima (el mismo conjunto que arma la barra del editor): párrafos, saltos, negrita, cursiva, subrayado, títulos H3/H4,
// listas y <span> con color y tamaño de letra. Sin otros atributos, ni imágenes, ni links: así nunca se guarda un <script> ni un onclick aunque alguien llame a la API
// a mano. El ÚNICO atributo permitido es `style` en <span>, y de él solo dos declaraciones con valores acotados (ver ALLOWED_STYLES): no entra `url()`, `expression()`
// ni nada que no sea un color o uno de los tamaños del editor.
//
// "Texto viejo": una descripción que no empieza con una etiqueta es texto plano de antes del editor. No hay migración de datos: se muestra con sus saltos de
// línea y, al guardarla de nuevo, se convierte en párrafos.
const sanitizeHtml = require("sanitize-html");

const MAX_HTML_LENGTH = 30000;
const ALLOWED_TAGS = ["p", "br", "strong", "em", "u", "h3", "h4", "ul", "ol", "li", "span"];
// Tamaños de letra del editor (px) y colores: hex de 3 o 6 dígitos, o rgb() (lo que deja el navegador al pegar texto con color de otro lado).
const FONT_SIZES = [12, 18, 24];
const ALLOWED_STYLES = {
  span: {
    color: [/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i, /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/i],
    "font-size": [new RegExp(`^(?:${FONT_SIZES.join("|")})px$`)],
  },
};

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const isHtml = (value) => /^\s*</.test(String(value));

/** Texto plano -> párrafos: cada línea es un <p> (una línea vacía, un <p></p>). Lo que no es texto se escapa. */
function plainToRichText(text) {
  if (text === undefined || text === null) return null;
  const value = String(text).replace(/\r\n?/g, "\n").trim();
  if (!value) return null;
  return value.split("\n").map((line) => `<p>${escapeHtml(line)}</p>`).join("");
}

/** HTML saneado (o texto plano) -> texto plano con saltos de línea; las listas con "• " o "1. ". */
function richTextToPlain(value) {
  if (value === undefined || value === null) return "";
  const raw = String(value);
  if (!isHtml(raw)) return raw.replace(/\r\n?/g, "\n").trim();

  let html = raw
    // TipTap mete un <p> dentro de cada <li>: se aplana para no duplicar el salto de línea.
    .replace(/<li>\s*<p>/gi, "<li>").replace(/<\/p>\s*<\/li>/gi, "</li>")
    .replace(/<ol>([\s\S]*?)<\/ol>/gi, (_m, inner) => {
      let n = 0;
      return inner.replace(/<li>/gi, () => { n += 1; return `${n}. `; });
    })
    .replace(/<li>/gi, "• ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h3|h4|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  html = html
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  return html.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Lo que se guarda en `Budgets.description`: HTML saneado, o null si no queda texto. Un texto sin etiquetas (llamada vieja o a mano) se envuelve en párrafos.
 * 400 si es demasiado largo.
 */
function sanitizeRichText(input) {
  if (input === undefined || input === null) return null;
  const raw = String(input);
  if (!raw.trim()) return null;
  if (raw.length > MAX_HTML_LENGTH * 2) throw fail("La descripción es demasiado larga.");

  const clean = isHtml(raw)
    ? sanitizeHtml(raw, {
      allowedTags: ALLOWED_TAGS,
      allowedAttributes: { span: ["style"] },
      allowedStyles: ALLOWED_STYLES,
      // Lo que no está en la lista se descarta CON su texto, salvo las etiquetas de formato que se pegan desde Word o la web (div, span, b, i) que dejan el texto.
      disallowedTagsMode: "discard",
      nonTextTags: ["script", "style", "textarea", "option", "noscript"],
      transformTags: { b: "strong", i: "em", div: "p" },
    }).trim()
    : plainToRichText(raw);

  // Sin texto (solo párrafos o viñetas vacíos) no hay descripción.
  if (!clean || !clean.replace(/<[^>]+>/g, "").replace(/&nbsp;|\s/g, "")) return null;
  if (clean.length > MAX_HTML_LENGTH) throw fail("La descripción es demasiado larga.");
  return clean;
}

module.exports = { sanitizeRichText, richTextToPlain, plainToRichText, MAX_HTML_LENGTH, FONT_SIZES };
