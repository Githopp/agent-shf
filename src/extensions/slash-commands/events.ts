/** One choice for a command's argument. */
export interface CommandOption {
  /** What the command receives as its argument when this is picked. */
  value: string;
  /** Shown instead of the value; defaults to the value. */
  label?: string;
  description?: string;
  /** The current setting: marked, and preselected when a menu opens. */
  active?: boolean;
  /** Picking it puts the command in the input to type the rest (a name, a
   *  label) instead of running it. Frontends without an input skip it. */
  edit?: boolean;
}

/** One section of `/settings` (`keys`, `backend`, `theme` …): a row in its
 *  first menu, and the menus and command under that row. */
export interface SettingsSection {
  /** The word after /settings: lowercase, no spaces. */
  name: string;
  /** Its row in /settings: the value now, and what it sets. */
  description: () => string;
  /** The choices for the word after `words`, the words after the section's
   *  name (as a command's menu); empty when nothing more is chosen. */
  menu: (words: string[]) => CommandOption[];
  /** Runs with the words after the section's name; with none it says what
   *  is set now. */
  handler: (args: string) => Promise<void> | void;
  /** Where its row goes in /settings, lowest first; default 100. */
  order?: number;
}

/** Events slash-commands owns. */
declare module "../../core/event-bus.js" {
  interface BusEvents {
    /** Add a section to /settings; one with the same name is replaced. */
    "settings:register-section": SettingsSection;
    "settings:unregister-section": { name: string };
    "command:register": {
      name: string;
      description: string;
      handler: (args: string) => Promise<void> | void;
      /** The argument's choices. Run without an argument, the command opens
       *  a menu over them; they also feed argument autocomplete. */
      options?: () => CommandOption[];
      /** Choices one word at a time (`/settings keys ? access r`): the choices for
       *  the word after `words`. A pick with choices after it opens them as
       *  the next menu; the command runs once the words have none. Defined as
       *  the handler `command-menu:<name>`, so other extensions can advise it. */
      menu?: (words: string[]) => CommandOption[];
    };
    "command:unregister": { name: string };
    "command:execute": { name: string; args: string };
  }
}
