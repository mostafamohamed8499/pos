"use client";

import { useRef, useState } from "react";
import Image from "next/image";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { ImageIcon, Loader2Icon, Trash2Icon, UploadIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { createClient } from "@/lib/supabase/client";
import { PRODUCT_IMAGES_BUCKET, productImageUrl, resizeImage } from "../images";

/**
 * Uploads straight to Storage with the user's session (RLS: owner/manager, own org folder).
 * The product row only points at the new file after the form is saved.
 */
export function ProductImageInput({
  orgId,
  productId,
  value,
  savedPath,
  onChange,
  disabled,
}: {
  orgId: string;
  productId: string;
  value: string | null;
  /** The path currently saved on the product; never deleted from here. */
  savedPath: string | null;
  onChange: (path: string | null) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("products");
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const url = productImageUrl(value);

  async function discardUnsaved(path: string | null) {
    // Clean up an upload the user replaced before saving.
    if (path && path !== savedPath) await createClient().storage.from(PRODUCT_IMAGES_BUCKET).remove([path]);
  }

  async function onFile(file: File) {
    setUploading(true);
    try {
      const blob = await resizeImage(file);
      const path = `${orgId}/${productId}/${crypto.randomUUID()}.webp`;
      const { error } = await createClient()
        .storage.from(PRODUCT_IMAGES_BUCKET)
        .upload(path, blob, { contentType: "image/webp", cacheControl: "31536000" });
      if (error) throw error;
      await discardUnsaved(value);
      onChange(path);
    } catch {
      toast.error(t("errors.imageFailed"));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="flex flex-col items-center gap-3">
      <div className="flex aspect-square w-full max-w-48 items-center justify-center overflow-hidden rounded-lg border bg-muted">
        {uploading ? (
          <Loader2Icon className="size-6 animate-spin text-muted-foreground" />
        ) : url ? (
          <Image src={url} alt="" width={192} height={192} unoptimized className="size-full object-cover" />
        ) : (
          <ImageIcon className="size-8 text-muted-foreground" />
        )}
      </div>
      {!disabled && (
        <>
          <input
            ref={inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            tabIndex={-1}
            onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
          />
          <div className="flex flex-wrap justify-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={uploading} onClick={() => inputRef.current?.click()}>
              <UploadIcon />
              {uploading ? t("uploading") : value ? t("changeImage") : t("chooseImage")}
            </Button>
            {value && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={uploading}
                onClick={async () => {
                  await discardUnsaved(value);
                  onChange(null);
                }}
              >
                <Trash2Icon />
                {t("removeImage")}
              </Button>
            )}
          </div>
          <p className="text-center text-xs text-muted-foreground">{t("imageHint")}</p>
        </>
      )}
    </div>
  );
}
