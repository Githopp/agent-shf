/** One choice for a command's argument. */
export interface CommandOption {
  /** What the command receives as its argument when this is picked. */
  value: string;
  /** Shown instead of the value; defaults to the value. */
  label?: string;
  description?: string;
  /** The current setting: marked, and preselected when a menu opens. */
  active?: boolean;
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
    };
    "command:unregister": { name: string };
    "command:execute": { name: string; args: string };
  }
}
