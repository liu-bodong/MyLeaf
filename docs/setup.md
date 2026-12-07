# Setting up MyLeaf on Linux or macOS

MyLeaf needs four things: TeX Live, Node.js 22, a Rust toolchain (to build
InstanTeX, its TeX engine) and git. These steps were tested on a clean
Ubuntu 24.04; other Linux distributions need the equivalent packages.

## 1. Install TeX Live and build tools

**Ubuntu or Debian:**

```bash
sudo apt-get update
sudo apt-get install -y git curl build-essential latexmk \
  texlive-latex-base texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended
```

**macOS** (with [Homebrew](https://brew.sh)):

```bash
xcode-select --install          # git and a C compiler, if not installed yet
brew install --cask mactex-no-gui
```

MacTeX adds `/Library/TeX/texbin` to `PATH`; open a new terminal afterwards.
Check with `which latexmk synctex kpsewhich`.

## 2. Install Node.js 22 and Rust

On both systems (distribution packages of Node.js are often too old):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
```

Open a new terminal so `nvm` and `cargo` are on `PATH`.

## 3. Get MyLeaf and build InstanTeX

```bash
git clone https://github.com/liu-bodong/MyLeaf.git
cd MyLeaf
nvm install                     # the version in .nvmrc
corepack enable                 # provides the pinned pnpm
pnpm install
vendor/instantex/build.sh       # about a minute, once
```

If InstanTeX is not built, MyLeaf still works and compiles everything with
`latexmk`, only slower.

## 4. Run

```bash
pnpm dev
```

Open <http://localhost:5173>. The first start takes a few seconds longer while
InstanTeX builds its LaTeX format. The server log should say
`Compiling with InstanTeX`, and the sample project "ICML 2027 example"
should compile.

Projects are stored in `apps/server/data`. Server settings (port, data
directory, InstanTeX path) are in the [README](../README.md#development).

## Troubleshooting

- **`pnpm: command not found`**: run `corepack enable` again in a shell where
  `node --version` prints v22.
- **`Compiling with latexmk only`** in the log: `vendor/instantex/build.sh`
  has not been run, or failed.
- **A compile fails with a missing `.sty` file**: install the TeX Live package
  that provides it (`texlive-*` on Debian/Ubuntu, `sudo tlmgr install <name>`
  on macOS).
