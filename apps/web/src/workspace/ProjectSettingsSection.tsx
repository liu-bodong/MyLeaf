import type { ProjectSettings } from '@myleaf/project';

interface ProjectSettingsSectionProps {
  readonly settings: ProjectSettings;
  readonly onChange: (settings: Partial<ProjectSettings>) => void;
}

/** The settings window's part for the open project, saved with the project. */
export function ProjectSettingsSection({ settings, onChange }: ProjectSettingsSectionProps) {
  return (
    <section aria-labelledby="settings-project">
      <h3 id="settings-project">This project</h3>
      <label className="settings-row">
        <span>
          Auto-compile
          <small>Compile after a pause in typing</small>
        </span>
        <input
          type="checkbox"
          checked={settings.autoCompile}
          onChange={(event) => onChange({ autoCompile: event.target.checked })}
        />
      </label>
      <label className="settings-row">
        <span>
          Draft images
          <small>Show images as boxes with their file name; fastest</small>
        </span>
        <input
          type="checkbox"
          checked={settings.draftImages}
          onChange={(event) => onChange({ draftImages: event.target.checked })}
        />
      </label>
    </section>
  );
}
