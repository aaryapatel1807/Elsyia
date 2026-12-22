import { useEffect, useRef } from "react";
import type { AssistantStatus } from "@/components/Orb";

/**
 * Minimal Luxury dome orb — dedicated canvas rendering matching the
 * Option 2 mockup exactly: a huge dense orange wireframe DOME
 * (hemisphere) rising from a horizon line like a sun, bright core
 * left-of-center, lat/long-style grid converging at the core,
 * subtle particles, horizon glow. Replaces the small sparse
 * full-sphere orb in this view only; Command Center orb untouched.
 */
export default function DomeOrb({ status }: { status: AssistantStatus }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let w = 0;
    let h = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    // Stable particle field (seeded positions, twinkle by time).
    const particles = Array.from({ length: 260 }, (_, i) => {
      const s = Math.sin(i * 127.1) * 43758.5453;
      const s2 = Math.sin(i * 311.7) * 12543.123;
      return {
        x: s - Math.floor(s),
        y: s2 - Math.floor(s2),
        r: 0.6 + ((i * 37) % 10) / 6,
        p: (i % 17) / 17,
      };
    });

    const resize = () => {
      const rect = canvas.parentElement?.getBoundingClientRect();
      if (!rect) return;
      w = rect.width;
      h = rect.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    if (canvas.parentElement) ro.observe(canvas.parentElement);

    const draw = (t: number) => {
      raf = requestAnimationFrame(draw);
      if (!w || !h) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const live = statusRef.current !== "idle";
      const pulse = 1 + Math.sin(t / (live ? 420 : 1600)) * (live ? 0.05 : 0.018);

      // Geometry — mockup proportions: dome base (horizon) at ~71.5% of
      // height, dome top at ~32%, width ~52% of screen.
      const cx = w / 2;
      const horizon = h * 0.715;
      const rx = Math.min(w * 0.2, h * 0.365);
      const ry = h * 0.398;
      const coreX = cx - rx * 0.34;
      const coreY = horizon - ry * 0.56;

      // Ambient glow behind dome.
      const amb = ctx.createRadialGradient(cx, horizon - ry * 0.35, 0, cx, horizon - ry * 0.35, rx * 1.9);
      amb.addColorStop(0, `rgba(255,122,26,${0.2 * pulse})`);
      amb.addColorStop(0.55, "rgba(255,100,20,0.07)");
      amb.addColorStop(1, "rgba(255,100,20,0)");
      ctx.fillStyle = amb;
      ctx.fillRect(0, 0, w, h);

      // Particles (denser near dome, sparse elsewhere).
      for (const p of particles) {
        const px = p.x * w;
        const py = p.y * h * 0.78;
        const dx = (px - cx) / (rx * 1.7);
        const dy = (py - (horizon - ry * 0.4)) / (ry * 1.5);
        const near = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy));
        const tw = 0.45 + 0.55 * Math.abs(Math.sin(t / 1400 + p.p * 6.28));
        const a = (0.05 + near * 0.55) * tw;
        if (a < 0.02) continue;
        ctx.beginPath();
        ctx.arc(px, py, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,180,100,${a})`;
        ctx.fill();
      }

      // Dome path.
      const dome = new Path2D();
      dome.ellipse(cx, horizon, rx, ry, 0, Math.PI, 0);
      dome.closePath();

      // Dome fill — bright core left-of-center fading to dark rim.
      ctx.save();
      ctx.clip(dome);
      const fill = ctx.createRadialGradient(coreX, coreY, 0, coreX, coreY, rx * 1.45);
      fill.addColorStop(0, `rgba(255,246,220,${0.98 * pulse})`);
      fill.addColorStop(0.08, "rgba(255,186,84,0.97)");
      fill.addColorStop(0.28, "rgba(244,110,18,0.95)");
      fill.addColorStop(0.55, "rgba(186,68,8,0.88)");
      fill.addColorStop(0.82, "rgba(104,38,5,0.78)");
      fill.addColorStop(1, "rgba(44,17,3,0.72)");
      ctx.fillStyle = fill;
      ctx.fillRect(cx - rx, horizon - ry, rx * 2, ry);

      // Dense grid: concentric rings around the core (latitude feel).
      ctx.lineWidth = 1;
      const maxR = rx * 1.55;
      for (let r = 10; r < maxR; r += Math.max(6.5, rx / 52)) {
        const fade = 1 - r / maxR;
        ctx.beginPath();
        ctx.ellipse(coreX, coreY, r, r * (ry / rx) * 1.06, 0, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,${175 + Math.round(fade * 55)},105,${0.16 + fade * 0.42})`;
        ctx.stroke();
      }
      // Radial spokes from the core (longitude feel), slowly rotating.
      const spokes = 120;
      const rot = t / 90000;
      for (let i = 0; i < spokes; i++) {
        const a = (i / spokes) * Math.PI * 2 + rot;
        ctx.beginPath();
        ctx.moveTo(coreX, coreY);
        ctx.lineTo(coreX + Math.cos(a) * maxR, coreY + Math.sin(a) * maxR * (ry / rx) * 1.06);
        ctx.strokeStyle = "rgba(255,190,115,0.3)";
        ctx.stroke();
      }
      // Horizontal latitude curves across the dome.
      for (let i = 1; i < 16; i++) {
        const f = i / 16;
        const y = horizon - ry * f;
        const halfW = rx * Math.sqrt(Math.max(0, 1 - f * f));
        ctx.beginPath();
        ctx.ellipse(cx, y, halfW, ry * 0.055, 0, 0, Math.PI);
        ctx.strokeStyle = "rgba(255,190,120,0.13)";
        ctx.stroke();
      }
      // Bottom shading — mockup dome darkens toward the horizon.
      const shade = ctx.createLinearGradient(0, horizon - ry * 0.55, 0, horizon);
      shade.addColorStop(0, "rgba(40,14,2,0)");
      shade.addColorStop(1, "rgba(40,14,2,0.42)");
      ctx.fillStyle = shade;
      ctx.fillRect(cx - rx, horizon - ry, rx * 2, ry);
      ctx.restore();

      // Rim — bright edge with glow.
      ctx.save();
      ctx.shadowColor = "rgba(255,130,40,0.95)";
      ctx.shadowBlur = 46 * pulse;
      ctx.beginPath();
      ctx.ellipse(cx, horizon, rx, ry, 0, Math.PI, 0);
      ctx.strokeStyle = "rgba(255,196,120,0.95)";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();

      // Core flare.
      const core = ctx.createRadialGradient(coreX, coreY, 0, coreX, coreY, rx * 0.26);
      core.addColorStop(0, `rgba(255,252,240,${0.95 * pulse})`);
      core.addColorStop(0.25, "rgba(255,220,160,0.55)");
      core.addColorStop(1, "rgba(255,180,90,0)");
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(coreX, coreY, rx * 0.26, 0, Math.PI * 2);
      ctx.fill();

      // Horizon glow line + ground rings.
      const hz = ctx.createLinearGradient(cx - rx * 1.9, 0, cx + rx * 1.9, 0);
      hz.addColorStop(0, "rgba(255,150,60,0)");
      hz.addColorStop(0.5, `rgba(255,190,115,${0.9 * pulse})`);
      hz.addColorStop(1, "rgba(255,150,60,0)");
      ctx.save();
      ctx.shadowColor = "rgba(255,130,40,0.8)";
      ctx.shadowBlur = 18;
      ctx.fillStyle = hz;
      ctx.fillRect(cx - rx * 1.9, horizon - 0.75, rx * 3.8, 1.5);
      ctx.restore();
      for (let i = 1; i <= 4; i++) {
        ctx.beginPath();
        ctx.ellipse(cx, horizon + i * 3, rx * (1 + i * 0.16), 4 + i * 3.2, 0, 0, Math.PI);
        ctx.strokeStyle = `rgba(255,160,80,${0.22 - i * 0.045})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} aria-hidden style={{ position: "absolute", inset: 0, pointerEvents: "none" }} />;
}
