// Stands in for native modules this fork doesn't ship (see `paths` in
// tsconfig.json). Leaving them external would make the compiled binary look
// them up in the current directory's node_modules, i.e. run a repo's code.
throw new Error('This native module is not included in this build')
