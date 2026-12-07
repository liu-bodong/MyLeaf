import type { ProjectSettings } from '@myleaf/project';
import { formatSeconds } from '../settings/settings.js';

interface CompileSettingsProps {
  readonly settings: ProjectSettings;
  /** Pause in typing before auto-compile, in milliseconds (a setting). */
  readonly autoCompileDelay: number;
  readonly onChange: (settings: Partial<ProjectSettings>) => void;
}

/** Checkboxes in the Recompile dropdown; finer options are in the settings window. */
export function CompileSettings({ settings, autoCompileDelay, onChange }: CompileSettingsProps) {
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
          <small>{`After a ${formatSeconds(autoCompileDelay)} pause in typing`}</small>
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
