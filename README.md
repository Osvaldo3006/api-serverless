# Serverless REST API on AWS with Terraform

A Node.js/Express REST API for users, products and product images, designed to run on AWS Lambda behind API Gateway, with Aurora Serverless v2 (MySQL) and S3, provisioned with Terraform and deployed by GitHub Actions through OIDC.

> **Status: never deployed.** To avoid AWS costs, nothing in this repository has run on AWS, and the deploy workflow has never run. What has been checked:
>
> - Unit tests, and integration tests against a local MySQL 8.0 server.
> - `terraform validate` and Checkov on every Terraform root, in CI.
> - actionlint on the workflows.
>
> Three behaviors depend on AWS itself and are untested: binary image delivery through API Gateway, the Aurora master user creating the API's database user, and whether the chosen Aurora engine version is available in a given region.

This repository started as an import of [DevOps-Project-22](https://github.com/NotHarshhaa/DevOps-Projects/tree/master/DevOps-Project-22) by [Harshhaa](https://github.com/NotHarshhaa) and has been reworked since: see [Credits](#credits).

## Architecture

```mermaid
flowchart LR
    client([Client]) -->|HTTPS, TLS 1.2| apigw[API Gateway<br/>regional, custom domain]

    subgraph vpc [VPC: private subnets only, no internet access]
        api[API Lambda]
        migrator[Migrator Lambda]
        aurora[(Aurora Serverless v2<br/>MySQL, encrypted)]
        sm_ep[Secrets Manager<br/>interface endpoint]
        s3_ep[S3 gateway endpoint]
    end

    apigw --> api
    api -->|TLS, app user| aurora
    migrator -->|TLS, master user| aurora
    api --> sm_ep
    migrator --> sm_ep
    api --> s3_ep --> s3[(S3 images bucket)]
    sm_ep --> sm[Secrets Manager]
```

- **Two Lambdas, one package.** The same zip is deployed twice. The API Lambda (`index.handler`) serves requests with a database user that can only `SELECT`, `INSERT`, `UPDATE` and `DELETE`. The migrator Lambda (`migrate.handler`) uses the Aurora master user to apply schema migrations and create the API's database user. Terraform invokes it during `apply`, so a failed migration fails the deploy.
- **Private networking.** Lambdas and Aurora live in private subnets with no NAT Gateway or internet gateway. Lambdas reach Secrets Manager through an interface endpoint and S3 through a gateway endpoint. Aurora accepts connections only from the Lambdas' security group.
- **Environments.** `dev` and `prod` are separate Terraform roots with separate state, intended for separate AWS accounts. They differ only in data protection: `prod` keeps deletion protection, final snapshots, 7 days of backups and 365 days of logs, and `dev` stays destroyable.

## API

All routes are at the root, with no version prefix. Authentication is HTTP Basic, checked on every request against a bcrypt hash: there are no sessions or tokens. Errors use the shape `{ "Status": 400, "Message": "..." }`. An unsupported method on a known path returns 405, and an unknown path returns 404.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/healthz` | No | Health check |
| POST | `/user` | No | Create a user |
| GET | `/user/:userId` | Yes, same user | Get your user, without the password |
| PUT | `/user/:userId` | Yes, same user | Update password, first and last name |
| POST | `/product` | Yes | Create a product, owned by the caller |
| GET | `/product/:productId` | No | Get a product |
| PUT | `/product/:productId` | Yes, owner | Replace every product field |
| PATCH | `/product/:productId` | Yes, owner | Update some product fields |
| DELETE | `/product/:productId` | Yes, owner | Delete a product and its images |
| GET | `/product/:productId/image` | Yes, owner | List a product's images |
| POST | `/product/:productId/image` | Yes, owner | Upload one JPG or PNG, as multipart field `image` |
| GET | `/product/:productId/image/:imageId` | Yes, owner | Get an image's metadata |
| DELETE | `/product/:productId/image/:imageId` | Yes, owner | Delete an image |

Request bodies:

```jsonc
// POST /user: the username must be an email address
{ "username": "jane@example.com", "password": "secret", "first_name": "Jane", "last_name": "Doe" }

// PUT /user/:userId: exactly these three fields
{ "password": "new-secret", "first_name": "Jane", "last_name": "Doe" }

// POST and PUT /product: every field. PATCH: any subset.
// SKUs are unique across all products. quantity is an integer from 0 to 100.
{ "name": "Chair", "description": "Wood", "sku": "SKU-1", "manufacturer": "Acme", "quantity": 5 }
```

## Security decisions

- **Least privilege in the database.** The API's database user has no DDL privileges, so a compromised API Lambda can't change the schema or create users. Only the migrator has the master credentials, and it doesn't serve traffic.
- **Encryption in transit and at rest.** Aurora requires TLS (`require_secure_transport`), and both Lambdas verify it against the RDS certificate bundle. Aurora and its secrets are encrypted with a customer managed KMS key with rotation enabled. The images bucket denies requests without TLS and object reads and writes that don't come through the VPC endpoint.
- **Secrets out of state.** RDS manages the master password in Secrets Manager. The API user's password is generated as an ephemeral value and stored with a write-only argument, so it never reaches the Terraform state.
- **Race-safe uniqueness.** Usernames and SKUs are checked by the application and also enforced by `UNIQUE` indexes, so simultaneous requests can't create duplicates.
- **Deploys without stored AWS keys.** GitHub Actions assumes AWS roles through OIDC. Each role's trust policy accepts only `deploy.yml`, from `main`, in its own GitHub environment, so a `dev` run can't assume a `prod` role.
- **Bounded deploy permissions.** The deploy role can only create or change IAM roles that carry the `lambda-boundary-<env>` permissions boundary, and can only pass them to Lambda. It can't delete or rewrite the history of the state and artifacts buckets. A separate read-only role produces the plan.
- **Reviewed, verified deploys.** `prod` applies only after a required reviewer approves the plan, and the apply stops if its plan differs from the approved one. A plan that would destroy or replace anything other than a Lambda resource fails. Each kept Lambda package gets a GitHub artifact attestation, and a rollback refuses a package whose attestation doesn't verify.
- **Supply chain.** Third-party actions are pinned to commit SHAs. CI runs `npm audit` and installs with `--ignore-scripts`. Dependabot proposes updates for npm packages and actions after a 7-day cooldown.
- **No secrets in logs.** The deploy workflow never prints plans or `terraform output`, since they can expose the account ID and resource ARNs.

## Infrastructure

```
terraform/
├── bootstrap/            # run once per AWS account
├── environments/
│   ├── dev/
│   └── prod/
└── modules/              # network, database, storage, iam, lambda, api-gateway
```

`terraform/bootstrap` runs once in each account, before the environment, and creates the state bucket, the artifacts bucket for rollback, the CloudWatch role API Gateway needs for access logs, the GitHub OIDC provider, the plan and deploy roles, and the permissions boundary. Its own state stays local on purpose: it is applied rarely and by hand, and keeping it out of the bucket the deploy role writes to protects the roles it describes.

Every root sets `allowed_account_ids`, so Terraform stops before changing anything if the credentials belong to another account.

## Continuous deployment

[`deploy.yml`](.github/workflows/deploy.yml) runs only by hand, from `main`, with three inputs: the environment, `deploy` or `rollback`, and for a rollback the version (`previous` or a commit SHA). It runs two jobs:

1. **plan**, with the read-only role: builds a deterministic zip, runs `terraform plan`, applies the destroy guard and lists the changes in the job summary.
2. **apply**, with the deploy role: waits for approval in `prod`, plans again, checks that the plan matches the approved one, and applies. A smoke test then requires `GET /healthz` to return 200 and `GET /product/0` to return 404, which proves the API Lambda reaches Aurora.

A package that passes the smoke test is kept in the artifacts bucket. The bucket keeps the current package and the 2 previous ones, and older ones for 60 days. A rollback restores the Lambda code only, not the infrastructure or the database schema, so migrations must stay compatible with the previous release (expand, then contract).

The one-time setup (GitHub environments, variables and the OIDC subject claim) is described in the header of `deploy.yml`.

## Known limits

- **Placeholder capacity values.** API Gateway throttling (10 requests per second, bursts of 20) and the API Lambda's reserved concurrency (10) are not based on measured traffic. Throttling applies to the whole stage, not per client. Reserved concurrency caps the connections to Aurora, but AWS requires 100 unreserved executions per account, so it fails to apply on accounts with a low concurrency quota. Set it to `-1` there.
- **Upload size.** The app sets no limit of its own. On AWS, uploads are bounded by Lambda's 6 MB request payload limit.
- **Rollback scope.** Rollback covers Lambda code only, as described above.

## Running locally

Requires Node.js 24 or later. Commands run from `serverless-api/`.

```sh
cp .env.example .env    # then fill in the database settings
npm install
npm run migrate         # apply pending migrations
npm start               # http://localhost:3000
npm test                # unit tests, no database needed
```

Integration tests need a MySQL server whose user can create users and grant privileges, for example:

```sh
docker run -d --name api-mysql -p 127.0.0.1:3306:3306 -e MYSQL_ROOT_PASSWORD=<password> mysql:8.0
npm run test:integration
```

Terraform 1.11 or later. To check a root without AWS credentials:

```sh
cd terraform/environments/dev
terraform init -backend=false
terraform validate
```

## Next steps for production

Left out on purpose, to keep cost and scope down:

- **NAT Gateway**, if the Lambdas ever need to call services that have no VPC endpoint.
- **AWS WAF** in front of API Gateway, and **per-client rate limits** with usage plans.
- **Amazon Cognito** or another identity provider instead of HTTP Basic.
- **Automatic rotation** of the API user's database secret. RDS already rotates the master secret.
- **Multi-region**: Aurora Global Database and S3 cross-region replication.
- **VPC Flow Logs** and **AWS X-Ray** tracing.
- **Remote state for bootstrap**, once more than one person administers the accounts.

## Credits

Based on [DevOps-Project-22](https://github.com/NotHarshhaa/DevOps-Projects/tree/master/DevOps-Project-22) from [NotHarshhaa/DevOps-Projects](https://github.com/NotHarshhaa/DevOps-Projects), by [Harshhaa](https://github.com/NotHarshhaa). The original provided the API and the initial Terraform and CI/CD layout. This repository reworks them with the changes described above.
