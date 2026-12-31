# Releasing

A signed tag starts the Release workflow. It runs the checks, builds the image for amd64 and arm64, starts each one and asks it for its version, pushes both to `ghcr.io/cevdetch/cevarr` and creates the GitHub Release from the changelog. It uses the token of the workflow, so there is no key to keep.

## Every release

1. On a branch, set the new version in `package.json` and write its section in the changelog:

   ```sh
   bunx git-cliff@2.14.2 --tag vX.Y.Z --unreleased --prepend CHANGELOG.md
   ```

   The section lands at the top of the file: move it below the introduction, and edit it so that it reads well to somebody who uses Cevarr. For 0.1.0 the section is there, and only its date is missing. Open the pull request as `chore: release X.Y.Z` and merge it.

2. Do a dry run, which builds and tries both images and pushes nothing:

   ```sh
   gh workflow run release.yml --ref main
   ```

3. When it has passed, tag `main`:

   ```sh
   git switch main && git pull --ff-only
   git tag -s vX.Y.Z -m vX.Y.Z
   git push origin vX.Y.Z
   ```

4. Check the result:

   ```sh
   docker buildx imagetools inspect ghcr.io/cevdetch/cevarr:X.Y.Z
   ```

The image gets the tags `X.Y.Z`, `X.Y` and `latest`. The tags `X.Y.Z-amd64` and `X.Y.Z-arm64` are the parts it is made of; leave them there.

## After the first release

- GitHub makes a new package private. Open the settings of the package and make it public, or nobody else can pull it.
- Name the image in `compose.yaml` and in the quick start, so that an installation no longer has to build it.

## When it fails

Before anything was pushed, fix the cause on `main`, delete the tag and set it again. Once the version is pushed, leave the tag alone and release the next patch version.
