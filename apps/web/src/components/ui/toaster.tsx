import { useEffect, useState, type CSSProperties } from "react";
import { Toaster as Sonner } from "sonner";

const isDark = () => document.documentElement.classList.contains("dark");

export function Toaster() {
  const [dark, setDark] = useState(isDark);
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(isDark()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return (
    <Sonner
      theme={dark ? "dark" : "light"}
      position="bottom-right"
      gap={8}
      offset={16}
      toastOptions={{ className: "font-sans! text-[13px]! shadow-[0_4px_16px_rgb(0_0_0/0.08)]!" }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "calc(var(--radius) * 1.4)",
        } as CSSProperties
      }
    />
  );
}
