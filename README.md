# MakhanaX

This project was generated using [Angular CLI](https://github.com/angular/angular-cli) version 22.1.3.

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

## AWS development frontend

Build CI deploys the validated `dev` build from `dist/makhana-x/browser` to
S3 and CloudFront. Build CI Test is a manual validation-only workflow; it does
not publish images or deploy. Automatic and manual AWS deployments share a
concurrency group, and automatic deployments reject superseded `dev` commits.

The deployment saves a release under `releases/<commit-sha>/` and backs up the
previous `latest/` under `backups/<run-id>-<run-attempt>/`. Release paths are
keyed by commit but are not immutable: rerunning a commit can update its files.
After deployment, the workflow waits for CloudFront invalidation and checks the
deployed HTML and referenced JavaScript and CSS, including their contents for
same-origin assets. If deployment or validation fails, it attempts to restore
the backup and invalidate CloudFront again; the workflow still reports failure.
A first deployment has no backup to restore.
The manual rollback workflow restores a specified 40-character release SHA.

The `development` GitHub environment must be trusted by the
`GitHubActions-S3-Deploy` OIDC role. In addition to its S3 permissions, the
role needs `cloudfront:CreateInvalidation` and `cloudfront:GetInvalidation`
for `arn:aws:cloudfront::468979786858:distribution/E40NQJ7TZ8TY9`.
After changing IAM permissions, verify a deployment and rollback end-to-end.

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

Set `PLAYWRIGHT_BASE_URL` to test an already deployed environment:

```bash
PLAYWRIGHT_BASE_URL=https://makhanax-dev.web.app npm run test:e2e
```

## Additional Resources

For more information on using the Angular CLI, including detailed command references, visit the [Angular CLI Overview and Command Reference](https://angular.dev/tools/cli) page.
