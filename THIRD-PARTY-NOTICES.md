# Third-Party Notices

Rin is licensed under the GNU General Public License v3.0 or later (see
`LICENSE`). The following third-party components are used by this project.
Their licenses are reproduced or linked below, as required by their terms.

## Runtime / bundled into the single-file executable

### Node.js — MIT
The `rin.exe` single-file build embeds a copy of the Node.js runtime via the
Node Single Executable Application (SEA) mechanism. Node.js is licensed under
the MIT license.

- Project: https://nodejs.org
- License: https://raw.githubusercontent.com/nodejs/node/main/LICENSE

### Git for Windows / MinGit — GPL-2.0
The `rin.exe` single-file build embeds a zip archive of Git for Windows
(MinGit) at the end of the executable, which is extracted to the OS temp
directory at first run. Git is licensed under the GNU General Public License
version 2. This embedded copy is a separate, independent program aggregated
with Rin purely for distribution convenience; it is not a modification or
derivative work of Rin, and it remains governed by its own GPL-2.0 license.

- Project: https://gitforwindows.org
- License: https://github.com/git-for-windows/git/blob/master/COPYING

## Build-time / development dependencies

These packages are used only while building or developing Rin and are not
bundled into the released executable:

| Package | License | Used for |
|---|---|---|
| [esbuild](https://github.com/evanw/esbuild) | MIT | bundling the CLI into the SEA blob |
| [postject](https://github.com/nodejs/postject) | MIT | injecting the SEA blob into the exe |
| [rcedit](https://github.com/electron/rcedit) | MIT | setting the exe icon/version resources |
| [TypeScript](https://github.com/microsoft/TypeScript) | Apache-2.0 | type checking |
| [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped) | MIT | Node type definitions |
