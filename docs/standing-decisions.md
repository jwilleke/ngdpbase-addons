# Standing decisions

This page records product decisions for ngdpbase add-ons. Rules about how work is planned, reviewed and merged are in [mjs-project-template docs/workflow.md](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md).

## Imports

- The phr add-on importer takes records through, converts them to FHIR records, and keeps the original file. Decided by jwilleke on 2026-12-13.

## Organization add-ons

- Add-ons are structured so one set of building blocks, such as accommodation, governance and accounting, and later rentals, can serve different kinds of organizations, such as condominiums, HOAs, clubs and landlords. The condo-management add-on is based on a condominium declaration and bylaws. Decided by jwilleke, recorded 2026-11-21.
