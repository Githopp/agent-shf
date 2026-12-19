-why is ash only half the terminal, but prompt "insert" is full size
-why can agent not read shell history, i know before it read all history, because it was put in some agent-sh memory, which was super annoying if the agent states old commands/output
 so solution? hmm
-the left command works like a charm, maybe second left could toggle a rw r switch. and e could edit model name, tho it would be better if there is a "rename models in the dropdown"
 also a h history toggle would be good so (h rw claude-code -)
-mistral vibe bridge also needed
-claudes follow up prompt -> follow up command, but still in agent-sh it needs to append the common ! from coding harnesses to run a shell command, but what happens after that, should the coding agent ash exit and run command. best case would be it runs normal in the terminal and the ash comes directly up with explanation and follow up command. this will be great for learning, but slow, so both need to be implemented. so history interactive and history direct. so here comes the hard part, the agent instructions and skills puh. so history on should instruct agent to be a "terminal helper" but when in a project it should just behave like a claude-code which is freshly started, which should work on the project. and here it gets funky, the jailed-agents should also be available (note how do they work in case of tools, how can the agent interactively get its tools? nix run or something, that give a jailed-agents the full power of nix with all tools but a sandbox in that folder, so rouge agent does not bonk with the system. what workflow activation sings and model selector makes perfect sense for claud/codex which have fixe dmodels, but the command switches configurations, so also strata+model and pi+provider+model. oh i got it the rw and hi hd is only shown when left command and toggler is active
-yes when left command and on model view enter is pressed -> model settings are pasted, but not the json it should be beautified, should read agent instructions (read write you are a terminal helper you give the user commands and evaluate the answer and give the user next command"

agent shell set - asset - command could be "as"



