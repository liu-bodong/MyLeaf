import type { ProjectSettings } from '@myleaf/project';

interface CompileSettingsProps {
  readonly settings: ProjectSettings;
  readonly onChange: (settings: Partial<ProjectSettings>) => void;
}

/** Checkboxes in the Recompile dropdown; finer options are in the settings window. */
export function CompileSettings({ settings, onChange }: CompileSettingsProps) {
  return (
    <>
      <label>
        <input
          type="checkbox"
          checked={settings.autoCompile}
          onChange={(event) => onChange({ autoCompile: event.target.checked })}
        />
        <span>
          Auto-compile
          <small>Update the PDF as you type</small>
        </span>
      </label>
      <label>
        <input
          type="checkbox"
          checked={settings.draftImages}
          onChange={(event) => onChange({ draftImages: event.target.checked })}
        />
        <span>
          Draft images
          <small>Show images as boxes with their file name; fastest</small>
        </span>
      </label>
    </>
  );
}
