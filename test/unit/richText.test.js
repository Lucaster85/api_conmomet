"use strict";
// Descripción con formato del presupuesto (PLAN_ANTICIPO_ACTUALIZACION.md etapa 2, FLOWS.md §110): saneado y paso a texto plano.
const { sanitizeRichText, richTextToPlain, plainToRichText } = require("../../helpers/richText");

describe("sanitizeRichText", () => {
  it("quita <script>, onclick y style, y deja el texto y el formato permitido", () => {
    const html = '<p onclick="x()" style="color:red">Hola <script>alert(1)</script><strong style="x">mundo</strong></p>';
    expect(sanitizeRichText(html)).toBe("<p>Hola <strong>mundo</strong></p>");
  });

  it("deja las etiquetas permitidas: negrita, cursiva, subrayado, títulos y listas", () => {
    const html = "<h3>T</h3><h4>t</h4><p><strong>a</strong><em>b</em><u>c</u></p><ul><li><p>uno</p></li></ul><ol><li><p>dos</p></li></ol>";
    expect(sanitizeRichText(html)).toBe(html);
  });

  it("descarta lo que no está en la lista (imágenes, links, tablas) sin dejar atributos", () => {
    const clean = sanitizeRichText('<p>Ver <a href="javascript:alert(1)">acá</a><img src="x" onerror="y()"></p><table><tr><td>celda</td></tr></table>');
    expect(clean).not.toMatch(/<a|<img|<table|href|onerror|javascript/);
    expect(clean).toContain("Ver");
    expect(clean).toContain("acá");
  });

  it("deja pasar el color y el tamaño de letra del editor en un <span>, y nada más del style", () => {
    const html = '<p><span style="color: #d32f2f; font-size: 18px">rojo</span> <span style="color:rgb(1, 2, 3)">rgb</span></p>';
    expect(sanitizeRichText(html)).toBe('<p><span style="color:#d32f2f;font-size:18px">rojo</span> <span style="color:rgb(1, 2, 3)">rgb</span></p>');
  });

  it("descarta los colores y tamaños que no son del editor, y los atributos de un <span>", () => {
    const clean = sanitizeRichText('<p><span style="color:expression(alert(1))">a</span><span style="background:url(x);font-size:99px">b</span><span class="q" onclick="z()">c</span></p>');
    expect(clean).toBe("<p><span>a</span><span>b</span><span>c</span></p>");
  });

  it("convierte b, i y div en strong, em y p (lo que se pega desde Word o la web)", () => {
    expect(sanitizeRichText("<div>x <b>y</b> <i>z</i></div>")).toBe("<p>x <strong>y</strong> <em>z</em></p>");
  });

  it("un texto plano se envuelve en párrafos y se escapa", () => {
    expect(sanitizeRichText("línea 1\nlínea <b>2</b>")).toBe("<p>línea 1</p><p>línea &lt;b&gt;2&lt;/b&gt;</p>");
  });

  it.each([[null], [undefined], [""], ["   "], ["<p></p>"], ["<p> </p><ul><li><p></p></li></ul>"]])("devuelve null si no queda texto (%p)", (value) => {
    expect(sanitizeRichText(value)).toBeNull();
  });

  it("rechaza con 400 una descripción demasiado larga", () => {
    expect.assertions(2);
    try {
      sanitizeRichText(`<p>${"a".repeat(31000)}</p>`);
    } catch (error) {
      expect(error.status).toBe(400);
      expect(error.message).toMatch(/demasiado larga/);
    }
  });
});

describe("richTextToPlain", () => {
  it("separa párrafos y títulos con saltos de línea y respeta las líneas en blanco", () => {
    expect(richTextToPlain("<h3>Alcance</h3><p>Uno</p><p></p><p>Dos</p>")).toBe("Alcance\nUno\n\nDos");
  });

  it("las listas con viñetas salen con \"• \" y las numeradas con \"1. \"", () => {
    expect(richTextToPlain("<ul><li><p>a</p></li><li><p>b</p></li></ul><ol><li><p>x</p></li><li><p>y</p></li></ol>")).toBe("• a\n• b\n1. x\n2. y");
  });

  it("el color y el tamaño no aparecen en el texto plano", () => {
    expect(richTextToPlain('<p>a <span style="color:#d32f2f">rojo</span> b</p>')).toBe("a rojo b");
  });

  it("un <br> es un salto de línea y las entidades vuelven a ser caracteres", () => {
    expect(richTextToPlain("<p>a<br>b &amp; c &lt;d&gt;</p>")).toBe("a\nb & c <d>");
  });

  it("un texto viejo sin etiquetas se devuelve tal cual", () => {
    expect(richTextToPlain("Primera línea\nSegunda")).toBe("Primera línea\nSegunda");
  });

  it.each([[null], [undefined], [""]])("vacío si no hay nada (%p)", (value) => {
    expect(richTextToPlain(value)).toBe("");
  });
});

describe("plainToRichText", () => {
  it("una línea por párrafo, con las líneas en blanco como párrafos vacíos, y ida y vuelta sin perder nada", () => {
    const html = plainToRichText("a\n\nb");
    expect(html).toBe("<p>a</p><p></p><p>b</p>");
    expect(richTextToPlain(html)).toBe("a\n\nb");
  });

  it("escapa el HTML y devuelve null si no hay texto", () => {
    expect(plainToRichText("<script>")).toBe("<p>&lt;script&gt;</p>");
    expect(plainToRichText("  ")).toBeNull();
    expect(plainToRichText(null)).toBeNull();
  });
});
