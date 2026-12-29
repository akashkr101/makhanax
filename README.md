# MakhanaX

A production-focused Angular application demonstrating Firebase integration, AWS delivery, Docker containerization, immutable releases, rollback automation, and CI/CD workflows.

## Highlights

- Angular 22 application
- Firebase Authentication and Firestore integration
- GitHub Actions build and deployment workflows
- AWS S3 and CloudFront delivery
- Immutable S3 releases and rollback support
- Docker image build, scanning, SBOM, and signing checks
- Playwright end-to-end tests

## Architecture

```mermaid
flowchart LR
    push["Push to dev, test or prod"] --> ci["Build CI: audit, test, build"]
    ci -->|validated artifact| cd["CD workflow"]
    cd --> hosting["Firebase Hosting"]
    cd --> rules["Firestore security rules"]
    ci -->|dev branch| aws["S3 + CloudFront"]
    ci -.->|test or prod, when enabled| awsenv["Isolated S3 + CloudFront"]
    hosting --> app["Angular app"]
    aws --> app
    awsenv -.-> app
    app --> firebase["Firebase Auth and Firestore"]
```

## Development server

To start a local development server, run:

```bash
ng serve
```

Once the server is running, open your browser and navigate to `http://localhost:4200/`. The application will automatically reload whenever you modify any of the source files.

## Code scaffolding

Angular CLI includes powerful code scaffolding tools. To generate a new component, run:

```bash
ng generate component component-name
```

For a complete list of available schematics (such as `components`, `directives`, or `pipes`), run:

```bash
ng generate --help
```

## Building

To build the project run:

```bash
ng build
```

This will compile your project and store the build artifacts in the `dist/` directory. By default, the production build optimizes your application for performance and speed.

## Docker

Build and run the production image locally:

```bash
docker build --build-arg BUILD_CONFIGURATION=production -t makhanax:local .
docker run --rm -p 8080:8080 makhanax:local
```

Open `http://localhost:8080` after the container starts.

Deployment defaults to Firebase only. To also publish container images after
a successful build on `dev`, `test`, or `prod`, set the repository Actions
variable `PUBLISH_CONTAINER_IMAGES` to `true` and configure the repository
secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. Container publishing keeps
its image scans, SBOMs, and signing checks when enabled.

Each branch has a stable tag and an immutable build tag:

```text
<dockerhub-username>/makhanax:dev
<dockerhub-username>/makhanax:dev-build-42-20260922-143015
<dockerhub-username>/makhanax:test
<dockerhub-username>/makhanax:test-build-43-20260922-143120
<dockerhub-username>/makhanax:prod
<dockerhub-username>/makhanax:prod-build-44-20260922-143225
```

The build number comes from GitHub Actions and the timestamp is UTC.

## AWS frontend deployment

Build CI deploys the validated `dev` build from `dist/makhana-x/browser` to
S3 and CloudFront. Optional isolated `test` and `prod` AWS deployments
are disabled until explicitly enabled with the repository variables below.
Automatic and manual deployments for each environment share a concurrency
group, and automatic deployments reject superseded branch commits.

The test and production deployments save a release under
`immutable-releases/<commit-sha>/` using conditional S3 uploads. Development
uses the legacy release path until the `AWS_DEV_IMMUTABLE_RELEASES_ENABLED`
repository variable is set to `true`, after its IAM permissions and bucket
policy have been updated. Leave that variable enabled when manually restoring
development's immutable releases. Each deployment backs up the previous `latest/` under
`backups/<run-id>-<run-attempt>/`. A manifest fixes the files and hashes for
each release; reruns resume only when the build is identical, and incomplete
or corrupt releases cannot be restored. Apply the bucket policy below to
enforce write-once behavior independently of the workflow. Existing
`releases/<commit-sha>/` releases remain available for manual rollback but are
legacy, mutable releases.
After deployment, the workflow waits for CloudFront invalidation and checks the
deployed HTML and referenced JavaScript and CSS, including their contents for
same-origin assets. If deployment or validation fails, it attempts to restore
the backup and invalidate CloudFront again; the workflow still reports failure.
A first deployment has no backup to restore. The manual rollback workflow
accepts an environment and a 40-character release SHA.

The `development` GitHub environment must be trusted by the
`GitHubActions-S3-Deploy` OIDC role. In addition to its S3 permissions, the
role needs `cloudfront:CreateInvalidation` and `cloudfront:GetInvalidation`
for `arn:aws:cloudfront::468979786858:distribution/E40NQJ7TZ8TY9`.
The role also needs `s3:GetObject` and `s3:PutObject` on
`immutable-releases/*`. The GitHub-hosted AWS CLI must support
`s3api put-object --if-none-match`.

Run `npm run test:deployment` to simulate the AWS workflow's backup and
rollback commands with a local mock. This checks restoration, missing backups,
manual rollback, and invalidation failures without accessing AWS. It is not a
substitute for an end-to-end rollback test in isolated AWS infrastructure.
The simulation requires Bash (on Windows, Git Bash is supported).

### Preparing test and production in AWS

These resources are not created by this repository and may incur AWS charges.
Keep deployment flags disabled until the resources and permissions are checked.
Firebase uses separate resources, but its CD workflow requires Build CI to
succeed: a failure in an enabled AWS deployment prevents Firebase CD for that run.

1. For each environment, create a **different** private, versioned S3 bucket
   in `ap-south-1`, with Block Public Access enabled and S3-managed encryption.
   Do not reuse the development bucket or distribution.
2. Create a separate CloudFront distribution for each bucket. Use its S3 REST
   origin with Origin Access Control, origin path `/latest`, HTTPS redirection,
   default root object `index.html`, and SPA 403/404 fallback to `/index.html`.
   Add the OAC read permission for `latest/*` to the bucket's existing policy,
   restricted to that distribution's ARN. Replace the placeholders below:

   ```json
   {
     "Sid": "AllowCloudFrontLatest",
     "Effect": "Allow",
     "Principal": { "Service": "cloudfront.amazonaws.com" },
     "Action": "s3:GetObject",
     "Resource": "arn:aws:s3:::BUCKET_NAME/latest/*",
     "Condition": {
       "StringEquals": {
         "AWS:SourceArn": "arn:aws:cloudfront::ACCOUNT_ID:distribution/DISTRIBUTION_ID"
       }
     }
   }
   ```

3. Create separate IAM OIDC roles for the GitHub `test` and `production`
   environments. Use the existing GitHub OIDC provider and restrict each
   role's trust policy to `token.actions.githubusercontent.com:aud` equal to
   `sts.amazonaws.com` and `token.actions.githubusercontent.com:sub` equal to
   `repo:akashkr101/makhanax:environment:test` or
   `repo:akashkr101/makhanax:environment:production`, respectively.
   Restrict each role's permissions to its own bucket and distribution:
   `s3:ListBucket` on the bucket; `s3:GetObject` on `latest/*`, `backups/*`,
   `immutable-releases/*`, and legacy `releases/*`; `s3:PutObject` on
   `latest/*`, `backups/*`, and `immutable-releases/*`; `s3:DeleteObject` on
   `latest/*` and `backups/*`; and `cloudfront:CreateInvalidation` and
   `cloudfront:GetInvalidation` on its distribution. Do not grant the role
   permission to modify the bucket policy or delete immutable releases. For
   each role, substitute `ACCOUNT_ID` and the GitHub `ENVIRONMENT` (`test` or
   `production`) in this trust policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": {
         "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
       },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": {
         "StringEquals": {
           "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
           "token.actions.githubusercontent.com:sub": "repo:akashkr101/makhanax:environment:ENVIRONMENT"
         }
       }
     }]
   }
   ```

4. Add the following **repository Actions variables** in GitHub. They are
   identifiers, not credentials. The URLs are HTTPS CloudFront URLs without a
   path. Use repository-level variables rather than environment-level variables
   so both environments can be compared for accidental resource reuse.

   | Test | Production |
   | --- | --- |
   | `AWS_TEST_S3_BUCKET` | `AWS_PRODUCTION_S3_BUCKET` |
   | `AWS_TEST_DISTRIBUTION_ID` | `AWS_PRODUCTION_DISTRIBUTION_ID` |
   | `AWS_TEST_FRONTEND_URL` | `AWS_PRODUCTION_FRONTEND_URL` |
   | `AWS_TEST_ROLE_ARN` | `AWS_PRODUCTION_ROLE_ARN` |
   | `AWS_TEST_DEPLOY_ENABLED` | `AWS_PRODUCTION_DEPLOY_ENABLED` |

   Set an environment's `*_DEPLOY_ENABLED` to `true` only when ready for
   deployments. A push to its branch then deploys after the Build CI build
   job succeeds.
   Restrict the GitHub `test` and `production` environments to their respective
   `test` and `prod` branches. Configure required reviewers as needed,
   particularly for `production`.
5. Add the following statements to each bucket's **existing** bucket policy,
   replacing `BUCKET_NAME`. Do not replace the OAC statement. These statements
   apply only to new immutable releases, not `latest/` or legacy releases.

   ```json
   {
     "Sid": "RequireConditionalReleaseWrites",
     "Effect": "Deny",
     "Principal": "*",
     "Action": "s3:PutObject",
     "Resource": "arn:aws:s3:::BUCKET_NAME/immutable-releases/*",
     "Condition": { "Null": { "s3:if-none-match": "true" } }
   }
   ```

   ```json
   {
     "Sid": "PreventReleaseDeletion",
     "Effect": "Deny",
     "Principal": "*",
     "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion"],
     "Resource": "arn:aws:s3:::BUCKET_NAME/immutable-releases/*"
   }
   ```

   The policy prohibits multipart uploads and S3 copy operations in this
   prefix; the release uploader uses conditional single-part uploads. Do not
   configure lifecycle expiration for this prefix, and restrict who can change
   bucket policies and lifecycle rules. This is not S3 Object Lock and does not
   prevent an authorized administrator from changing those controls.
   Apply these statements to the development bucket as well before enabling
   `AWS_DEV_IMMUTABLE_RELEASES_ENABLED`.
6. First deploy and test in an isolated non-production environment, including
   a controlled failed deployment and rollback. Verify CloudFront content and
   invalidation completion before enabling production. Local mock tests do
   not prove that AWS permissions, bucket policies, or rollback work live.

## Pull request reviews

The repository code owner is `@akashkr101`. GitHub automatically requests
their review for non-draft pull requests from other authors when the
`CODEOWNERS` file exists on the target branch. GitHub does not allow authors
to approve their own pull requests.

## SonarQube analysis

SonarQube runs separately from Build CI on pushes to `dev`, `test`, and `prod`.
An offline Sonar runner or a failed quality gate does not block the build,
image publishing, or deployment. To run an analysis manually, open GitHub
Actions, select **SonarQube**, choose **Run workflow**, and select a branch.
Both automatic and manual runs require the self-hosted Windows runner and the
`SONAR_HOST_URL` and `SONAR_TOKEN` repository secrets.

## Inventory and orders

Stock is the number of packs available for purchase for each product and size.
Placing an order atomically deducts its quantities in Firestore. Admin
confirmation does not deduct them again, and cancellation restores them once.
Legacy orders without a stock reservation are deducted once when advanced by
an admin. Concurrent orders cannot reserve the same final units.

The storefront and cart subscribe to live product updates. Items that become
unavailable remain visible in the cart with a warning and block checkout until
removed or reduced. Checkout refreshes stock from the server before submission,
and the Firestore transaction and Security Rules perform the final availability check.
Saving product details preserves stock consumed while the editor is open.
An explicit stock edit is rejected if the stock changed since opening it.

The Firebase-only deployment uses Hosting, Authentication, and Firestore on the
Spark plan, within their free quotas. Checkout and admin order status actions
use Firestore transactions, not Cloud Functions. Security Rules enforce customer
ownership, catalog prices, order totals, and matching atomic stock deductions.
Orders support up to eight distinct product/pack combinations to stay within
Firestore rule access and evaluation limits; quantities are unaffected.
Confirmation emails use the existing EmailJS configuration from the admin portal.

### Numeric customer and order references

Numeric references are separate from Firestore document IDs and are allocated
transactionally. Each project has independent customer and order sequences.
Deleted records can leave gaps. Existing records retain their original document
IDs; their complete original ID is displayed until a reference is backfilled.
The order counter contains the latest checkout request ID, which is an opaque
UUID generated by the storefront and readable by signed-in users.

**Do not deploy the new frontend or rules to an existing database before its
backfill.** Deployment is held by default until the repository variable
`NUMERIC_REFERENCES_DEV_READY`, `NUMERIC_REFERENCES_TEST_READY`, or
`NUMERIC_REFERENCES_PROD_READY` is set to `true` for that environment. Automatic
frontend rollback is also held unless the corresponding
`NUMERIC_REFERENCES_DEV_ROLLBACK_READY`, `NUMERIC_REFERENCES_TEST_ROLLBACK_READY`,
or `NUMERIC_REFERENCES_PROD_ROLLBACK_READY` is `true`. Set the rollback variable
only after verifying that the actual previous frontend supports numeric
references. Manual rollback after migration likewise requires confirming that
the chosen release is compatible. Old frontends cannot create new customers or
orders under the new rules.

For **each** project independently, first test this procedure outside
production and obtain a verified restorable backup. The migration requires
Admin SDK Application Default Credentials with access to that project; never
paste credentials into chat or commit them. Existing Firebase CLI login alone
may not provide Application Default Credentials.

1. Schedule a maintenance window, stop every trusted backend/Admin SDK writer
   (including any separately deployed Cloud Functions), and prevent concurrent
   deployments. The maintenance rules stop all client writes but cannot stop
   privileged writers that bypass Firestore rules.
2. Deploy the maintenance rules with
   `npx firebase-tools@15.33.0 deploy --config firebase.maintenance.json --only firestore:rules --project PROJECT_ID --non-interactive`
   and verify that client writes are blocked. Keep writes paused through the
   entire migration and rollout.
3. Run the read-only inventory:
   `node scripts/backfill-reference-numbers.mjs --project PROJECT_ID`.
   It reports only counts, validates existing references and counters, and
   stops on duplicates or inconsistent state.
4. After confirming the backup and write freeze, run
   `node scripts/backfill-reference-numbers.mjs --project PROJECT_ID --apply --writes-paused-and-backup-verified`.
   The operation is resumable and verifies the result. If it fails, keep writes
   paused, investigate, and rerun; do not reset counters or remove references.
5. Set that project's `NUMERIC_REFERENCES_*_READY` repository variable only
   after verification, then run the validated deployment for that branch.
   Verify both the Firebase and enabled AWS frontend, rules, login, and an
   eight-product checkout before ending maintenance. Existing browser sessions
   must refresh; stale clients are denied when attempting old-format writes.
6. If rollout fails before a compatible frontend is available, keep writes
   paused and use the verified data/rules/frontend recovery plan. Do not restore
   an old frontend against the new rules. Enable automatic frontend rollback
   only after its previous artifact is known to be compatible.

CD deploys Firestore rules before the validated frontend and does not enable
billing or deploy Cloud Functions. Each environment's deployment account needs
Firebase Rules Admin, Service Usage Consumer, and Hosting deployment access.
The optional Cloud Functions source remains
in the repository for emulator regression tests; deploying it separately would
require Blaze, but it is not used by the Spark application.

Run the inventory and access-control regression suite with
`npm run test:security` after installing the root and backend dependencies.
It uses the `demo-makhanax` emulators and creates/removes a dummy local SMTP
override, without accessing production mail secrets. Move any existing
`functions/.secret.local` aside before running it; it never overwrites that file.

The repository retains only `dev`, `test`, and `prod`. Automatic dependency
update PRs are disabled to prevent recreating temporary branches; dependency
alerts remain enabled and updates must be applied explicitly.

## Running unit tests

To execute unit tests with the [Vitest](https://vitest.dev/) test runner, use the following command:

```bash
ng test
```

## Running end-to-end tests

Run the Playwright browser smoke suite locally:

```bash
npx playwright install chromium
npm run test:e2e
```

For the login and checkout flow, run `npm run test:e2e:emulator`. This starts
local Firebase Auth and Firestore emulators with a disposable demo project and
an emulator-only Angular configuration; it does not use a live Firebase
project. Java 21, the Firebase CLI's emulator prerequisites, and Chromium are
required. Ports 9099, 8081, and 4211 must be available.

Set `PLAYWRIGHT_BASE_URL` to test an already deployed environment:

```bash
PLAYWRIGHT_BASE_URL=https://makhanax-dev.web.app npm run test:e2e
```

## Additional Resources

For more information on using the Angular CLI, including detailed command references, visit the [Angular CLI Overview and Command Reference](https://angular.dev/tools/cli) page.
