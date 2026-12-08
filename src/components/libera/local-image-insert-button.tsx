"use client";

import { Images } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { nativeMenuPointBelow, popupNativeMenu, type NativeMenuEntry } from "./native-menu";
import { ToolbarMenu } from "./toolbar-menu";

const menuItem = "flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-[13px] hover:bg-muted focus:bg-muted focus:outline-none";

/** The menu both Markdown editors show for an image already on this computer. */
export function localImageMenuItems(t: (key: "fromNotebook" | "fromGallery") => string, onFromNotebook: () => void, onFromGallery?: () => void): NativeMenuEntry[] {
  return [
    { id: "image-notebook", label: t("fromNotebook"), onSelect: onFromNotebook },
    ...(onFromGallery ? [{ id: "image-gallery", label: t("fromGallery"), onSelect: onFromGallery }] : []),
  ];
}

/**
 * One toolbar button for images that already exist: an image file of this
 * notebook, or a gallery photo. The desktop app opens the OS menu; the browser
 * an in-page one.
 */
export function LocalImageInsertButton({ className, onFromNotebook, onFromGallery }: {
  className: string;
  onFromNotebook: () => void;
  onFromGallery?: () => void;
}) {
  const t = useTranslations("localImageMenu");
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [nativeOpen, setNativeOpen] = useState(false);
  const choose = (run: () => void) => { setOpen(false); run(); };

  return <>
    <button
      ref={anchor}
      type="button"
      className={className}
      aria-label={t("button")}
      aria-haspopup="menu"
      aria-expanded={open || nativeOpen}
      title={t("title")}
      // Keep the caret where it is: the image goes there.
      onMouseDown={(event) => event.preventDefault()}
      onClick={async () => {
        const button = anchor.current;
        if (open || !button || !window.liberaMenu) { setOpen((value) => !value); return; }
        setNativeOpen(true);
        const shown = await popupNativeMenu(localImageMenuItems(t, onFromNotebook, onFromGallery), nativeMenuPointBelow(button));
        setNativeOpen(false);
        if (!shown) setOpen(true);
      }}
    >
      <Images aria-hidden className="h-4 w-4" />
    </button>
    {open ? <ToolbarMenu anchorRef={anchor} label={t("button")} width={200} onClose={() => setOpen(false)}>
      <button type="button" role="menuitem" className={menuItem} onClick={() => choose(onFromNotebook)}>{t("fromNotebook")}</button>
      {onFromGallery ? <button type="button" role="menuitem" className={menuItem} onClick={() => choose(onFromGallery)}>{t("fromGallery")}</button> : null}
    </ToolbarMenu> : null}
  </>;
}
