import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { LocaleSwitcher } from "./locale-switcher";

// Shell for the auth and onboarding screens.
export function CenteredCard({
  title,
  description,
  children,
  headerActions,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  headerActions?: ReactNode;
}) {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 bg-muted/40 p-4">
      <div className="flex w-full max-w-sm justify-end gap-1">
        <LocaleSwitcher />
        {headerActions}
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-xl">{title}</CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </main>
  );
}
