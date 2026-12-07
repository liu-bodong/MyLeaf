# InstanTeX

[InstanTeX](https://github.com/liu-bodong/instantex) (Apache-2.0) is the TeX
engine MyLeaf compiles with (ADR 0017): a port of TeX and pdfTeX to Rust that
runs pdfLaTeX documents several times faster than pdfLaTeX, by resuming from
a snapshot of the state after the preamble.

`build.sh` clones the pinned commit and builds `build/bin/instantex`. It needs
git and a Rust toolchain (`cargo`, from <https://rustup.rs>), and at run time
a TeX Live installation, whose fonts and packages InstanTeX reads.

The server uses `build/bin/instantex`, or the binary `MYLEAF_INSTANTEX`
names. Without one, every document compiles with latexmk.
