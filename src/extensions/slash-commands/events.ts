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

/** Events slash-commands owns. */
declare module "../../core/event-bus.js" {
  interface BusEvents {
    "command:register": {
      name: string;
      description: string;
      handler: (args: string) => Promise<void> | void;
      /** The argument's choices. Run without an argument, the command opens
       *  a menu over them; they also feed argument autocomplete. */
      options?: () => CommandOption[];
      /** Choices one word at a time (`/backend ? access r`): the choices for
       *  the word after `words`. A pick with choices after it opens them as
       *  the next menu; the command runs once the words have none. Defined as
       *  the handler `command-menu:<name>`, so other extensions can advise it. */
      menu?: (words: string[]) => CommandOption[];
    };
    "command:unregister": { name: string };
    "command:execute": { name: string; args: string };
  }
}
