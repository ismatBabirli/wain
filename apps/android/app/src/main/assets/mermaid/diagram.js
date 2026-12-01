"use strict";

// Draws the job MermaidDiagram.kt hands over through `WainDiagram`: a drawing kept from before, or a
// source to draw. Reports the SVG and its own size back, or that mermaid refused it.
(async () => {
  const host = window.WainDiagram;
  try {
    const job = JSON.parse(host.job());
    const svg = job.svg ?? (await draw(job.source, job.theme));
    const { width, height } = show(svg);
    host.drawn(svg, width, height);
  } catch {
    host.failed();
  }
})();

// Mermaid is megabytes, so a kept drawing is shown without it.
function loadMermaid() {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "mermaid.tiny.js";
    script.onload = () => resolve(window.mermaid);
    script.onerror = reject;
    document.head.append(script);
  });
}

async function draw(source, theme) {
  const mermaid = await loadMermaid();
  mermaid.initialize({
    startOnLoad: false,
    // A PR body is someone else's text: strict escapes HTML in labels and drops click handlers.
    securityLevel: "strict",
    // A diagram that fails to parse is shown as its code, so mermaid's error picture is never wanted.
    suppressErrorRendering: true,
    theme,
    fontFamily: "sans-serif",
    // Without it a long note keeps its text on one line and runs out of its box.
    sequence: { wrap: true },
  });
  return (await mermaid.render("diagram-svg", source)).svg;
}

// The app sizes the view off the size this returns, so the picture fills the view's width, never
// past its own, and takes its height from its viewBox.
function show(svg) {
  const box = document.getElementById("diagram");
  box.innerHTML = svg;
  const picture = box.querySelector("svg");
  const view = picture.viewBox.baseVal;
  let { width, height } = view ?? {};
  if (!width || !height) {
    ({ width, height } = picture.getBoundingClientRect());
    picture.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  if (!width || !height) throw new Error("empty diagram");
  picture.removeAttribute("height");
  picture.setAttribute("width", "100%");
  picture.style.maxWidth = `${width}px`;
  return { width, height };
}
