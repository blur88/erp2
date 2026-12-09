# ERP

An ERP system for inventory, sales and purchasing, shipped as container images and run from a prebuilt production stack.

## Release & distribution

**Release**:
A versioned, published cut of `main`, named `vX.Y.Z`, identical across the GitHub release, its git tag and its images.
_Avoid_: Build, deploy, version bump

**Release repository**:
The Docker Hub repository `blur88/erp2`: every Release's images by version plus the latest ones, and the source production runs from.
_Avoid_: erp2 repo, prod repo

**Master repository**:
The Docker Hub repository `blur88/master`: the owner's private image store, shared across their projects; not used by production.
_Avoid_: Main repo, `blur88/all`

## Installations

**Production VM**:
The ERP2 installation that runs published Release images for live business use and holds its real business data. Before go-live it is used only for pre-go-live verification and may hold representative test data instead (see [First production deployment](README.md#first-production-deployment)). Routine installation, Updates and service management are performed through `setup.sh`; Restore and Major upgrades follow their runbooks.

**Development VM**:
The separate environment where ERP2 source code is developed, tested and built locally. Its data, credentials and locally built images are independent of the Production VM.

**Update**:
Moving the Production VM to a newer published Release through `setup.sh`, after a fresh Verified Backup is confirmed.
_Avoid_: Deploy, upgrade (for this operation)

## Database

**Migration**:
A TypeORM-managed schema change.

**Major upgrade**:
A move of a PostgreSQL cluster from one major version to another.
_Avoid_: Migration

## Backup & Restore

**Backup**:
One complete, consistent recovery set taken at a single Recovery point: the ERP database, the PostgreSQL roles it needs, the uploaded files, and a record of when it was taken, from which Release, and how to check it is intact. A Backup missing any part, or failing its check, is not a Backup.
_Avoid_: Dump, snapshot, archive

**Recovery point**:
The point in time represented by a Backup's database snapshot. ERP2 records the snapshot request time as a conservative estimate of that point. The restored database may include changes committed between the recorded time and actual snapshot acquisition. An attempt's start time is not its Recovery point.

**Verified Backup**:
A Backup whose every part passed its integrity checks, whose archive was read back intact from Backup storage, and whose Release is known. Verified says the Backup is whole; it does not say the Backup has been restored. Only a Restore drill shows that.
_Avoid_: Tested backup, restorable backup

**Backup storage**:
The persistent directory within an ERP2 installation that holds its Backups, and the only record of which Backups exist. It shares the VM's storage with the live data, so it does not protect against losing the VM or the machine.
_Avoid_: Local copy, backup bucket

**VM backup**:
A copy of the whole ERP2 virtual machine, taken by the infrastructure outside ERP2. ERP2 neither manages nor verifies it, so it is not a Backup and never counts towards one.
_Avoid_: Backup (for this meaning), snapshot

**Restore drill**:
A timed rehearsal that restores a Backup into a clean, isolated recovery environment, separate from the installation that took the Backup, and proves ERP2 works from it.
_Avoid_: Restore test (when meaning the full rehearsal)

## Analytics

**Business calendar**:
The calendar in the timezone configured in Regional Settings, used to determine business dates and reporting periods. See [ADR-0006](docs/adr/0006-business-calendar.md) for the analytics decision and its [#2147](https://github.com/blur88/erp2/issues/2147) / [PR #2159](https://github.com/blur88/erp2/pull/2159) evidence.
