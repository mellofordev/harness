import { Check, ChevronDown, CornerLeftUp, Folder, FolderOpen, FolderPlus } from "lucide-react";
import { useState } from "react";
import { errorMessage, useCreateFolder, useFolder } from "@/lib/api";
import { folderName } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

const storageKey = "harness.folder";

export function useChosenFolder() {
  const [folder, setFolder] = useState(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  function choose(next: string | null) {
    setFolder(next);
    try {
      if (next) localStorage.setItem(storageKey, next);
      else localStorage.removeItem(storageKey);
    } catch {}
  }
  return [folder, choose] as const;
}

const row =
  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";
const field =
  "h-9 w-full rounded-lg border bg-transparent px-3 text-sm outline-none focus-visible:border-input placeholder:text-muted-foreground";

function NewFolder({ parent, onDone }: { parent: string; onDone: (path: string | null) => void }) {
  const [name, setName] = useState("");
  const create = useCreateFolder(onDone);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() && !create.isPending) create.mutate({ parent, name });
      }}
    >
      <div className="flex gap-2">
        <input
          autoFocus
          aria-label="Folder name"
          placeholder="Folder name"
          className={field}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Button type="button" variant="ghost" className="h-9" onClick={() => onDone(null)}>
          Cancel
        </Button>
        <Button type="submit" className="h-9" disabled={!name.trim() || create.isPending}>
          Create
        </Button>
      </div>
      {create.isError && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {errorMessage(create.error, "Couldn’t reach the server.")}
        </p>
      )}
    </form>
  );
}

function FolderBrowser({ start, onChoose }: { start: string; onChoose: (path: string) => void }) {
  const [path, setPath] = useState(start);
  const [draft, setDraft] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const { data, error, isPlaceholderData } = useFolder(path);

  function open(next: string) {
    setPath(next);
    setDraft(null);
    setCreating(false);
  }

  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (draft?.trim()) open(draft.trim());
        }}
      >
        <input
          aria-label="Folder path"
          spellCheck={false}
          className={field}
          value={draft ?? (error ? path : (data?.path ?? path))}
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
      <div className="-mx-1 h-72 overflow-y-auto">
        {error ? (
          <div className="grid justify-items-start gap-2 px-2.5 py-1.5 text-sm">
            <p role="alert" className="text-destructive">
              {errorMessage(error, "Couldn’t reach the server.")}
            </p>
            <Button variant="outline" size="sm" onClick={() => open("~")}>
              Go to home folder
            </Button>
          </div>
        ) : (
          data && (
            <>
              {data.parent && (
                <button type="button" className={row} onClick={() => open(data.parent!)}>
                  <CornerLeftUp />
                  <span className="text-muted-foreground">Up one folder</span>
                </button>
              )}
              {data.folders.map((name) => (
                <button
                  type="button"
                  key={name}
                  className={row}
                  onClick={() => open(`${data.path === "/" ? "" : data.path}/${name}`)}
                >
                  <Folder />
                  <span className="truncate">{name}</span>
                </button>
              ))}
              {data.folders.length === 0 && (
                <p className="px-2.5 py-1.5 text-sm text-muted-foreground">No folders inside.</p>
              )}
            </>
          )
        )}
      </div>
      {data && !error && (
        <div className="border-t pt-4">
          {creating ? (
            <NewFolder
              key={data.path}
              parent={data.path}
              onDone={(created) => (created ? open(created) : setCreating(false))}
            />
          ) : (
            <div className="flex items-center gap-3">
              <Button variant="ghost" onClick={() => setCreating(true)}>
                <FolderPlus /> New folder
              </Button>
              <p className="min-w-0 flex-1 text-right text-xs text-balance text-muted-foreground">
                {data.refusal}
              </p>
              <Button
                className="max-w-1/2"
                disabled={data.refusal !== null || isPlaceholderData || draft !== null}
                onClick={() => onChoose(data.path)}
              >
                <span className="truncate">Use {folderName(data.path)}</span>
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function FolderMenu({
  folder,
  recent,
  onChange,
}: {
  folder: string | null;
  recent: string[];
  onChange: (folder: string | null) => void;
}) {
  const [browsing, setBrowsing] = useState(false);
  const choices = folder && !recent.includes(folder) ? [folder, ...recent] : recent;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="mt-2 ml-1.5 max-w-full gap-2 font-normal text-muted-foreground"
              title={folder ?? undefined}
            />
          }
        >
          <Folder />
          <span className="truncate">{folder ? folderName(folder) : "New project"}</span>
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
          {choices.map((path) => (
            <DropdownMenuItem key={path} onClick={() => onChange(path)}>
              <Folder />
              <span className="min-w-0">
                <span className="block truncate">{folderName(path)}</span>
                <span className="block truncate text-xs text-muted-foreground">{path}</span>
              </span>
              {path === folder && <Check className="ml-auto" />}
            </DropdownMenuItem>
          ))}
          {choices.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem onClick={() => setBrowsing(true)}>
            <FolderOpen /> Choose a folder…
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onChange(null)}>
            <FolderPlus />
            <span className="min-w-0">
              <span className="block">New project</span>
              <span className="block text-xs text-muted-foreground">
                Creates a folder in harness/projects
              </span>
            </span>
            {folder === null && <Check className="ml-auto" />}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={browsing} onOpenChange={setBrowsing}>
        <DialogContent className="gap-4 p-5 sm:max-w-lg">
          <DialogTitle>Choose a folder</DialogTitle>
          <DialogDescription>
            Both agents can create, change and delete files in it without asking you.
          </DialogDescription>
          <FolderBrowser
            start={folder ?? "~"}
            onChoose={(path) => {
              onChange(path);
              setBrowsing(false);
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
