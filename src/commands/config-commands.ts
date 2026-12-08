import { color, resetColorCache } from '../formatting';
import { loadConfig, getConfigSetting, setConfigSetting, unsetConfigSetting, VALID_CONFIG_KEYS } from '../config';
import { printError } from './helpers';
import { debug } from '../utils/debug';
import { getBinaryName } from '../utils/binaryName';
import { isJsonMode, setResult } from '../utils/output';
import { printableName, quotedName } from '../utils/keyCollision';

/**
 * #305 F131: a setting's value as a line of text prints it. The one free
 * text setting (`committer`) may hold a control character: spelled `$'…'`,
 * as a name is. `--json` gives the value as it is.
 */
const shown = (value: unknown): string => printableName(String(value));

export function handleConfig(setting?: string, value?: string, options?: { list?: boolean }) {
  debug('handleConfig called', { setting, value, options });
  // Handle the --list option
  if (options?.list) {
    if (isJsonMode()) {
      setResult({ settings: [
        { key: 'colors', description: 'Enable/disable colored output (true/false)' },
        { key: 'theme', description: 'UI theme (default/dark/light)' },
      ] });
      return;
    }
    console.log();
    console.log(`${color.green('colors'.padEnd(15))}: Enable/disable colored output (true/false)`);
    console.log(`${color.green('theme'.padEnd(15))}: UI theme (default/dark/light)`);
    return;
  }

  // If no setting provided, show all settings
  if (!setting) {
    const config = loadConfig();

    if (isJsonMode()) {
      setResult(config);
      return;
    }

    console.log();

    for (const [key, val] of Object.entries(config)) {
      console.log(`${color.green(key.padEnd(15))}: ${shown(val)}`);
    }

    console.log(`\nUse \`${getBinaryName()} config --help\` to see available options`);
    return;
  }

  // If only setting provided, show that setting's value
  if (!value) {
    const currentValue = getConfigSetting(setting);
    if (currentValue !== null) {
      console.log(`${color.green(setting)}: ${shown(currentValue)}`);
      return { [setting]: currentValue };
    }
    printError(`Setting ${quotedName(setting)} does not exist`, 'NOT_FOUND');
    return undefined;
  }

  // If both setting and value provided, update the setting
  const result = setConfigSetting(setting, value);
  if (!result.ok) {
    printError(result.message, result.code);
    return undefined;
  }
  resetColorCache();
  console.log(`Updated ${color.green(setting)} to: ${shown(value)}`);
  return { [setting]: value };
}

const isConfigKey = (setting: string): boolean => (VALID_CONFIG_KEYS as readonly string[]).includes(setting);

/**
 * A config write that failed: the lock was busy for the whole wait (#261), or
 * config.json does not parse (#213). Its message is the whole story — one
 * line, IO in both modes (#203: printError routes to the envelope in JSON mode).
 */
function printWriteFailure(error: unknown): void {
  printError(error instanceof Error ? error.message : String(error), 'IO');
}

export function configSet(setting: string, value: string): { key: string; value: string; previous: unknown } | undefined {
  debug('configSet called', { setting, value });
  if (!isConfigKey(setting)) {
    printError(`Setting ${quotedName(setting)} does not exist`, 'NOT_FOUND');
    return undefined;
  }
  try {
    const previous = getConfigSetting(setting);
    // A rejected value writes nothing and fails the command (#273).
    const result = setConfigSetting(setting, value);
    if (!result.ok) {
      printError(result.message, result.code);
      return undefined;
    }
    resetColorCache();
    console.log(`Changing ${setting} from ${shown(previous)} to ${shown(value)}`);
    console.log(`${setting} set to ${shown(value)}`);
    return { key: setting, value, previous };
  } catch (error) {
    printWriteFailure(error);
    return undefined;
  }
}

/**
 * `config unset <key>` (#213): remove the setting from config.json so it
 * follows the default again, including later changes to the default.
 */
export function configUnset(setting: string): { key: string; value: unknown; previous: unknown } | undefined {
  debug('configUnset called', { setting });
  if (!isConfigKey(setting)) {
    printError(`Setting ${quotedName(setting)} does not exist`, 'NOT_FOUND');
    return undefined;
  }
  try {
    const previous = getConfigSetting(setting);
    const result = unsetConfigSetting(setting);
    if (!result.ok) {
      printError(result.message, result.code);
      return undefined;
    }
    resetColorCache();
    const value = getConfigSetting(setting);
    console.log(`${setting} reset to its default: ${shown(value)} (was ${shown(previous)})`);
    return { key: setting, value, previous };
  } catch (error) {
    printWriteFailure(error);
    return undefined;
  }
}
