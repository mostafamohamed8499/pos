"use client";

import { PrinterIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export function InvoicePrintButton({ label }: { label: string }) {
  return (
    <Button variant="outline" size="sm" onClick={() => window.print()}>
      <PrinterIcon /> {label}
    </Button>
  );
}
