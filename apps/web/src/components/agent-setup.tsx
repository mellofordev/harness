import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Tabs } from "@base-ui/react/tabs";
import { agentNames, type AgentName, type AgentOptions, type Choice, type Choices, type Settings } from "@harness/contracts";
import { Check, Crown, Minus, Plus, Repeat, Search, SlidersHorizontal } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { errorMessage, useAgentOptions, type Setup } from "@/lib/api";
import { AgentLogo } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

const storageKey = "harness.agents";
const takeTurns = "take-turns";
const leadTab = "lead";
const behaviorTab = "behavior";
const radio =
  "flex cursor-pointer items-start gap-3 rounded-lg border border-foreground/10 px-3.5 py-2.5 outline-none select-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring data-checked:border-foreground/25 data-checked:bg-foreground/8 [&_svg]:size-4";

function ChoiceGroup<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: { value: Value; name: string; detail: string }[];
  onChange: (value: Value) => void;
}) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 text-[13px] font-medium">{label}</legend>
      <RadioGroup
        aria-label={label}
        value={value}
        onValueChange={(next) => onChange(next as Value)}
        className="grid grid-cols-2 gap-2"
      >
        {options.map((option) => (
          <Radio.Root key={option.value} value={option.value} className={radio}>
            <span className="grid gap-0.5 text-left">
              <span className="text-[13px]">{option.name}</span>
              <span className="text-xs leading-snug text-muted-foreground">{option.detail}</span>
            </span>
            <Radio.Indicator className="ml-auto shrink-0 pt-0.5">
              <Check />
            </Radio.Indicator>
          </Radio.Root>
        ))}
      </RadioGroup>
    </fieldset>
  );
}

function BehaviorPanel({ settings, onChange }: { settings: Settings; onChange: (settings: Partial<Settings>) => void }) {
  const budget = (next: number) => onChange({ turnBudget: Math.min(50, Math.max(1, next)) });
  return (
    <div className="grid min-w-0 flex-1 content-start gap-5 overflow-y-auto p-4">
      <ChoiceGroup
        label="How the agents work"
        value={settings.mode}
        onChange={(mode) => onChange({ mode })}
        options={[
          { value: "team", name: "Team", detail: "The lead can hand work to the others." },
          { value: "solo", name: "Solo", detail: "The lead does everything itself." },
        ]}
      />
      <ChoiceGroup
        label="Your messages wake"
        value={settings.wake}
        onChange={(wake) => onChange({ wake })}
        options={[
          { value: "lead", name: "The lead", detail: "The lead decides who else to involve." },
          { value: "everyone", name: "Everyone", detail: "Every agent reads and acts on it." },
        ]}
      />
      <div className="grid gap-2">
        <span className="text-[13px] font-medium" id="turn-budget">
          Turns per message
        </span>
        <div className="flex items-center gap-3">
          <div role="group" aria-labelledby="turn-budget" className="flex items-center rounded-lg border border-foreground/10">
            <Button type="button" variant="ghost" size="icon" aria-label="Fewer turns" onClick={() => budget(settings.turnBudget - 1)}>
              <Minus />
            </Button>
            <output className="w-8 text-center text-[13px] tabular-nums">{settings.turnBudget}</output>
            <Button type="button" variant="ghost" size="icon" aria-label="More turns" onClick={() => budget(settings.turnBudget + 1)}>
              <Plus />
            </Button>
          </div>
          <p className="text-xs leading-snug text-muted-foreground">How many turns each agent may take before it waits for you.</p>
        </div>
      </div>
    </div>
  );
}

export function useSavedSetup() {
  const [setup, setSetup] = useState<Setup>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<Setup>;
      return { lead: saved.lead ?? null, choices: saved.choices ?? {} };
    } catch {
      return { lead: null, choices: {} };
    }
  });
  function save(next: Setup) {
    setSetup(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {}
  }
  return [setup, save] as const;
}

function useAgentChoice(agent: AgentName, choice: Choice | undefined) {
  const { data, error } = useAgentOptions(agent);
  const model = choice?.model ?? data?.model ?? null;
  const effort = choice?.effort ?? data?.effort ?? null;
  const nameOf = (options: AgentOptions["models"] = [], value: string | null) =>
    options.find((option) => option.value === value)?.name ?? value;
  return {
    data,
    error,
    model,
    effort,
    modelName: nameOf(data?.models, model),
    effortName: nameOf(data?.efforts, effort),
  };
}

function OptionList({
  label,
  value,
  initial,
  options,
  onChange,
}: {
  label: string;
  value: string | null;
  initial: string | null;
  options: AgentOptions["models"];
  onChange: (value: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector("[data-checked]")?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <RadioGroup
      ref={list}
      aria-label={label}
      value={value}
      onValueChange={(next) => next && onChange(next)}
      className="min-h-0 flex-1 overflow-y-auto p-1.5"
    >
      {options.map((option) => (
        <Radio.Root
          key={option.value}
          value={option.value}
          className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 outline-none select-none hover:bg-foreground/8 focus-visible:bg-foreground/8"
        >
          <span className="truncate">{option.name}</span>
          <span className="ml-auto flex shrink-0 items-center text-xs text-muted-foreground">
            <Radio.Indicator>
              <Check className="size-4 text-foreground" />
            </Radio.Indicator>
            {option.value === initial && option.value !== value && "Default"}
          </span>
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}

function AgentPanel({
  agent,
  choice,
  search,
  onChange,
}: {
  agent: AgentName;
  choice: Choice | undefined;
  search: RefObject<HTMLInputElement | null>;
  onChange: (choice: Choice) => void;
}) {
  const [term, setTerm] = useState("");
  const { data, error, model, effort } = useAgentChoice(agent, choice);
  if (!data?.models.length) {
    return (
      <p className="p-4 text-muted-foreground">
        {error
          ? errorMessage(error, `Couldn’t load ${agent}’s models.`)
          : data
            ? `${agent} doesn’t offer a choice of models.`
            : "Loading models…"}
      </p>
    );
  }
  const found = data.models.filter(({ name }) => name.toLowerCase().includes(term.trim().toLowerCase()));
  const chooseModel = (next: string) => onChange({ model: next, effort: choice?.effort ?? null });
  return (
    <>
      <div className="flex min-w-0 flex-1 flex-col">
        <label className="flex h-10 shrink-0 items-center gap-2 border-b px-3.5 text-muted-foreground">
          <Search className="size-4 shrink-0" />
          <input
            ref={search}
            aria-label={`Search ${agent} models`}
            placeholder="Search models"
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
            value={term}
            onChange={(event) => setTerm(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && term && found[0]) chooseModel(found[0].value);
            }}
          />
        </label>
        {found.length ? (
          <OptionList label="Model" value={model} initial={data.model} options={found} onChange={chooseModel} />
        ) : (
          <p className="px-4 py-3 text-muted-foreground">No matching models.</p>
        )}
      </div>
      {data.efforts.length > 0 && (
        <div className="flex w-36 shrink-0 flex-col border-l">
          <p className="flex h-10 shrink-0 items-center border-b px-4 text-muted-foreground">Reasoning</p>
          <OptionList
            label="Reasoning"
            value={effort}
            initial={data.effort}
            options={data.efforts}
            onChange={(next) => model && onChange({ model, effort: next })}
          />
        </div>
      )}
    </>
  );
}

function LeadPanel({
  lead,
  isNew,
  running,
  onChange,
}: {
  lead: AgentName | null;
  isNew: boolean;
  running: boolean;
  onChange: (lead: AgentName | null) => void;
}) {
  const options = [
    ...agentNames.map((name) => ({ value: name, icon: <AgentLogo name={name} />, name })),
    ...(isNew ? [{ value: takeTurns, icon: <Repeat />, name: "Take turns" }] : []),
  ];
  return (
    <div className="min-w-0 flex-1 overflow-y-auto p-4">
      <h3 className="font-medium">Who should lead?</h3>
      <p className="mt-1 mb-4 text-[13px] text-balance text-muted-foreground">
        {running
          ? "The agents are working. Stop them to change the lead."
          : "The lead plans the work, shares it out and replies to you."}
      </p>
      <RadioGroup
        aria-label="Lead"
        value={lead ?? takeTurns}
        disabled={running}
        onValueChange={(next) => onChange(agentNames.find((name) => name === next) ?? null)}
        className="grid gap-2"
      >
        {options.map(({ value, icon, name }) => (
          <Radio.Root
            key={value}
            value={value}
            className="flex h-11 cursor-pointer items-center gap-3 rounded-lg border border-foreground/10 px-3.5 outline-none select-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring data-checked:border-foreground/25 data-checked:bg-foreground/8 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:size-4"
          >
            {icon}
            {name}
            <Radio.Indicator className="ml-auto">
              <Check />
            </Radio.Indicator>
          </Radio.Root>
        ))}
      </RadioGroup>
    </div>
  );
}

function Section({ value, icon, title, detail }: { value: string; icon: ReactNode; title: string; detail?: string | null }) {
  return (
    <Tabs.Tab
      value={value}
      aria-label={title}
      className="flex w-full items-center gap-2.5 rounded-lg p-2.5 text-left outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring data-active:bg-foreground/10 sm:px-3 sm:py-2 [&_svg]:size-4 [&_svg]:shrink-0"
    >
      {icon}
      <span className="hidden min-w-0 sm:block">
        <span className="block truncate text-[13px]">{title}</span>
        {detail && <span className="block truncate text-xs text-muted-foreground">{detail}</span>}
      </span>
    </Tabs.Tab>
  );
}

function AgentSection({ agent, choice }: { agent: AgentName; choice: Choice | undefined }) {
  const { modelName, effortName, error } = useAgentChoice(agent, choice);
  const detail = [modelName, effortName].filter(Boolean).join(", ") || (error ? "Unavailable" : "Loading…");
  return <Section value={agent} icon={<AgentLogo name={agent} />} title={agent} detail={detail} />;
}

const logosShown = 3;

export function AgentSetup({
  setup,
  isNew,
  running,
  onLead,
  onChoices,
  settings,
  onSettings,
}: {
  setup: Setup;
  isNew: boolean;
  running: boolean;
  onLead: (lead: AgentName | null) => void;
  onChoices: (choices: Choices) => void;
  settings?: Settings;
  onSettings?: (settings: Partial<Settings>) => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const leadFirst = agentNames.toSorted((a, b) => Number(b === setup.lead) - Number(a === setup.lead));
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            className="h-8 gap-2 px-2.5 text-[13px] font-normal text-muted-foreground"
          />
        }
      >
        <span className="flex items-center gap-1.5">
          {leadFirst.slice(0, logosShown).map((agent) => (
            <AgentLogo key={agent} name={agent} className="size-3.5" />
          ))}
          {leadFirst.length > logosShown && `+${leadFirst.length - logosShown}`}
        </span>
        Configure
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        aria-label="Configure agents"
        className="w-[36rem] max-w-[calc(100vw-1.5rem)]"
        initialFocus={(type) => (type === "touch" ? true : search.current)}
      >
        <Tabs.Root
          orientation="vertical"
          defaultValue={leadTab}
          className="flex h-[min(21.25rem,var(--available-height))]"
        >
          <Tabs.List
            className="flex shrink-0 flex-col gap-0.5 overflow-y-auto border-r p-1.5 sm:w-44"
            aria-label="Settings"
          >
            <Section value={leadTab} icon={<Crown />} title="Lead" detail={setup.lead ?? "Take turns"} />
            {settings && (
              <Section
                value={behaviorTab}
                icon={<SlidersHorizontal />}
                title="Behavior"
                detail={`${settings.mode === "solo" ? "Solo" : "Team"}, ${settings.turnBudget} turns`}
              />
            )}
            <hr className="mx-2 my-1.5 border-foreground/10" />
            {agentNames.map((agent) => (
              <AgentSection key={agent} agent={agent} choice={setup.choices[agent]} />
            ))}
          </Tabs.List>
          <Tabs.Panel value={leadTab} tabIndex={-1} className="flex min-w-0 flex-1 outline-none">
            <LeadPanel lead={setup.lead} isNew={isNew} running={running} onChange={onLead} />
          </Tabs.Panel>
          {settings && onSettings && (
            <Tabs.Panel value={behaviorTab} tabIndex={-1} className="flex min-w-0 flex-1 outline-none">
              <BehaviorPanel settings={settings} onChange={onSettings} />
            </Tabs.Panel>
          )}
          {agentNames.map((agent) => (
            <Tabs.Panel key={agent} value={agent} tabIndex={-1} className="flex min-w-0 flex-1 outline-none">
              <AgentPanel
                agent={agent}
                choice={setup.choices[agent]}
                search={search}
                onChange={(choice) => onChoices({ ...setup.choices, [agent]: choice })}
              />
            </Tabs.Panel>
          ))}
        </Tabs.Root>
      </PopoverContent>
    </Popover>
  );
}
