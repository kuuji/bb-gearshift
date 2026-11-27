import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { MAX_PACE_PROVIDERS, MAX_PACE_SNAPSHOT_AGE_MINUTES } from "@/lib/pace";
import { useEditor } from "./context";
import { Field, IconButton, IssueList, NumField, Section, SectionReset, SwitchField } from "./fields";
import { getAt, issuesUnder, listMove, listRemove, type Path } from "./helpers";

export function ProviderPreferenceField({ label, hint, path, omitEmpty }: {
  label: string; hint: string; path: Path; omitEmpty?: boolean;
}) {
  const { draft, providers, set } = useEditor();
  const id = useId();
  const [selected, setSelected] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const list = (getAt(draft, path) as string[] | undefined) ?? [];
  const full = list.length >= MAX_PACE_PROVIDERS;
  const available = (providers ?? []).filter((provider) => !list.includes(provider.id));
  const names = new Map((providers ?? []).map((provider) => [provider.id, provider.displayName || provider.id]));
  const selectedProvider = available.find((provider) => provider.id === selected);
  const write = (next: string[]) => set(path, omitEmpty && next.length === 0 ? undefined : next);
  const add = () => {
    if (!selectedProvider || full) return;
    write([...list, selectedProvider.id]);
    setSelected("");
  };
  const move = (index: number, delta: -1 | 1) => {
    write(listMove(list, index, delta));
    const provider = list[index]!;
    setAnnouncement(`${names.get(provider) ?? provider} moved to preference ${index + delta + 1} of ${list.length}.`);
  };

  return (
    <Field label={label} hint={<span id={`${id}-hint`}>{hint}</span>} path={path} htmlFor={id}>
      <div className="flex flex-col gap-1.5">
        <div className="flex gap-1.5">
          <Select id={id} aria-describedby={`${id}-hint`} value={selectedProvider?.id ?? ""} disabled={full || available.length === 0} onChange={(event) => setSelected(event.target.value)}>
            <option value="">{full ? `Maximum of ${MAX_PACE_PROVIDERS} providers reached` : available.length ? "Select a provider" : "No additional providers available"}</option>
            {available.map((provider) => <option key={provider.id} value={provider.id}>{names.get(provider.id)}</option>)}
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={full || !selectedProvider} onClick={add}>Add provider</Button>
        </div>
        {list.length > 0 ? (
          <ol className="flex list-decimal flex-col gap-1 pl-6">
            {list.map((provider, index) => {
              const name = names.get(provider) ?? provider;
              return (
                <li key={provider}>
                  <div className="flex items-center gap-1">
                    <span className="min-w-0 flex-1 break-words text-sm">{name}</span>
                    <IconButton name="ArrowUp" label={`Move ${name} up in ${label}`} disabled={index === 0} keepFocusWhenDisabled onClick={() => move(index, -1)} />
                    <IconButton name="ArrowDown" label={`Move ${name} down in ${label}`} disabled={index === list.length - 1} keepFocusWhenDisabled onClick={() => move(index, 1)} />
                    <IconButton name="X" label={`Remove ${name} from ${label}`} onClick={() => write(listRemove(list, index))} />
                  </div>
                </li>
              );
            })}
          </ol>
        ) : null}
        <p className="sr-only" role="status">{announcement}</p>
      </div>
    </Field>
  );
}

export function PaceSettings() {
  const { issues } = useEditor();
  const roleIssues = issuesUnder(issues, "subagentPace.roles");
  return (
    <Section
      title="Sub-agent provider pace"
      description="Choose providers for new sub-agents using subscription usage on the parent environment’s host."
      actions={<SectionReset label="sub-agent provider pace" paths={["subagentPace"]} />}
    >
      <SwitchField label="Route by subscription pace" path={["subagentPace", "enabled"]} />
      <ProviderPreferenceField
        label="Default provider preference"
        hint="Add providers in preference order. Set a different order inside a role’s settings."
        path={["subagentPace", "providers"]}
      />
      <NumField label="Over-pace margin (percentage points)" path={["subagentPace", "overPaceMargin"]} min={0} max={100} />
      <NumField label="Under-pace margin (percentage points)" path={["subagentPace", "underPaceMargin"]} min={0} max={100} />
      <NumField label="Maximum snapshot age (minutes)" path={["subagentPace", "maxSnapshotAgeMinutes"]} min={1} max={MAX_PACE_SNAPSHOT_AGE_MINUTES} step={1} />
      <IssueList issues={roleIssues.filter((issue) => issue.path === "subagentPace.roles" || /^Invalid role ID|^Unknown role/.test(issue.message))} />
    </Section>
  );
}
