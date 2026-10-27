"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArchiveIcon, ArchiveRestoreIcon, ChevronDownIcon, ChevronUpIcon, GripVerticalIcon, PencilIcon, PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { reorderCategories, setCategoryActive } from "../category-actions";
import { CategoryDialog, type CategoryRow } from "./category-dialog";

export function CategoriesManager({ categories, canEdit }: { categories: CategoryRow[]; canEdit: boolean }) {
  const t = useTranslations("categories");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const [, startTransition] = useTransition();
  // One reorder in flight at a time, so requests can't finish out of order.
  const [reordering, startReorder] = useTransition();
  // Stable id so dnd-kit's aria-describedby matches between server and client render.
  const dndId = useId();

  const [active, setActive] = useState(() => categories.filter((c) => c.is_active));
  const archived = categories.filter((c) => !c.is_active);
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<CategoryRow | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [archiving, setArchiving] = useState<CategoryRow | null>(null);

  // Server data wins after every refresh (reset during render, not in an effect).
  const [serverCategories, setServerCategories] = useState(categories);
  if (serverCategories !== categories) {
    setServerCategories(categories);
    setActive(categories.filter((c) => c.is_active));
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function persistOrder(next: CategoryRow[]) {
    if (reordering) return;
    setActive(next);
    startReorder(async () => {
      const result = await reorderCategories(next.map((c) => c.id));
      if (!result.ok) {
        toast.error(t("reorderFailed"));
        router.refresh(); // show the order the server actually has
      }
    });
  }

  function move(index: number, delta: -1 | 1) {
    if (reordering) return;
    const target = index + delta;
    if (target < 0 || target >= active.length) return;
    persistOrder(arrayMove(active, index, target));
  }

  function onDragEnd(event: DragEndEvent) {
    const { active: dragged, over } = event;
    if (!over || dragged.id === over.id) return;
    const from = active.findIndex((c) => c.id === dragged.id);
    const to = active.findIndex((c) => c.id === over.id);
    persistOrder(arrayMove(active, from, to));
  }

  function toggleActive(category: CategoryRow, isActive: boolean) {
    startTransition(async () => {
      const result = await setCategoryActive(category.id, isActive);
      if (result.ok) toast.success(isActive ? t("restored") : t("archived"));
      else toast.error(tCommon(result.error === "forbidden" ? "forbidden" : "unexpectedError"));
    });
  }

  const label = (c: CategoryRow) => (locale === "en" && c.name_en ? c.name_en : c.name_ar);
  const secondary = (c: CategoryRow) => (locale === "en" ? c.name_ar : c.name_en);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        {canEdit && (
          <Button
            onClick={() => {
              setEditing(null);
              setDialogOpen(true);
            }}
          >
            <PlusIcon />
            {t("new")}
          </Button>
        )}
      </div>

      {active.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <DndContext id={dndId} sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={active.map((c) => c.id)} strategy={verticalListSortingStrategy}>
            <ul className="divide-y rounded-lg border">
              {active.map((c, index) => (
                <SortableRow key={c.id} id={c.id} disabled={!canEdit || reordering}>
                  {(handle) => (
                    <>
                      {canEdit && handle}
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{label(c)}</div>
                        {secondary(c) && <div className="truncate text-xs text-muted-foreground">{secondary(c)}</div>}
                      </div>
                      <span className="text-sm whitespace-nowrap text-muted-foreground">
                        {t("productsCount", { countText: formatNumber(c.productCount, locale) })}
                      </span>
                      {canEdit && (
                        <div className="flex items-center">
                          <Button variant="ghost" size="icon-sm" aria-label={tCommon("moveUp")} disabled={reordering || index === 0} onClick={() => move(index, -1)}>
                            <ChevronUpIcon />
                          </Button>
                          <Button variant="ghost" size="icon-sm" aria-label={tCommon("moveDown")} disabled={reordering || index === active.length - 1} onClick={() => move(index, 1)}>
                            <ChevronDownIcon />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={tCommon("edit")}
                            onClick={() => {
                              setEditing(c);
                              setDialogOpen(true);
                            }}
                          >
                            <PencilIcon />
                          </Button>
                          <Button variant="ghost" size="icon-sm" aria-label={tCommon("archive")} onClick={() => setArchiving(c)}>
                            <ArchiveIcon />
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </SortableRow>
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      )}

      <div>
        <Button variant="link" className="px-0" onClick={() => setShowArchived((v) => !v)}>
          {showArchived ? t("hideArchived") : t("showArchived")} ({formatNumber(archived.length, locale)})
        </Button>
      </div>

      {showArchived && (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-muted-foreground">{t("archivedTitle")}</h2>
          {archived.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("emptyArchived")}</p>
          ) : (
            <ul className="divide-y rounded-lg border bg-muted/30">
              {archived.map((c) => (
                <li key={c.id} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1 truncate text-muted-foreground">{label(c)}</div>
                  {canEdit && (
                    <Button variant="ghost" size="sm" onClick={() => toggleActive(c, true)}>
                      <ArchiveRestoreIcon />
                      {tCommon("restore")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {canEdit && <CategoryDialog open={dialogOpen} onOpenChange={setDialogOpen} category={editing} />}

      <AlertDialog open={!!archiving} onOpenChange={(open) => !open && setArchiving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("archiveConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("archiveConfirmBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (archiving) toggleActive(archiving, false);
                setArchiving(null);
              }}
            >
              {tCommon("archive")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SortableRow({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled: boolean;
  children: (handle: React.ReactNode) => React.ReactNode;
}) {
  const tCommon = useTranslations("common");
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });

  const handle = (
    <button
      type="button"
      ref={setActivatorNodeRef}
      {...attributes}
      {...listeners}
      aria-label={tCommon("dragToReorder")}
      className="cursor-grab touch-none rounded p-1 text-muted-foreground hover:bg-muted active:cursor-grabbing"
    >
      <GripVerticalIcon className="size-4" />
    </button>
  );

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`flex items-center gap-3 bg-background px-3 py-2 ${isDragging ? "relative z-10 shadow-md" : ""}`}
    >
      {children(handle)}
    </li>
  );
}
