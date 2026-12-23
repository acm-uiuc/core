prod_aws_account = 298118738376
dev_aws_account = 427040638965
current_aws_account := $(shell aws sts get-caller-identity --query Account --output text)
current_active_region = "us-east-2"

src_directory_root = src/
dist_ui_directory_root = dist_ui/
integration_test_directory_root = tests/live_integration/
yarn_install_params = --production --frozen-lockfile
yarn_env = npm_config_arch=arm64 npm_config_platform=linux npm_config_libc=glibc
GIT_HASH := $(shell git rev-parse --short HEAD)

.PHONY: clean build_funding_vote


clean:
	rm -rf .aws-sam
	rm -rf node_modules/
	rm -rf src/api/node_modules/
	rm -rf src/ui/node_modules/
	rm -rf dist/
	rm -rf dist_ui/
	rm -rf dist_devel/
	rm -rf coverage/

# If needed, setup QEMU emulation first: docker run --rm --privileged multiarch/qemu-user-static --reset -p yes
build: src/
	yarn
	yarn build
	cp -r src/api/resources/ dist/api/resources
	rm -rf dist/lambda/sqs
	mkdir -p dist_ui/docs/
	docker run --platform linux/arm64/v8 --rm -v "$(shell pwd)/dist/lambda":/var/task -v "$(shell pwd)/dist_ui":/var/dist_ui -e RunEnvironment -e VITE_BUILD_HASH public.ecr.aws/sam/build-nodejs24.x:latest \
	sh -c "npm i -g yarn && $(yarn_env) yarn $(yarn_install_params) && \
			node /var/task/createSwagger.mjs && \
			rm /var/task/createSwagger* && \
			rm /var/task/generateClients* && \
			rm /var/task/package-*.json && \
			rm /var/task/package.json && \
			rm /var/task/yarn.lock && \
			rm -rf node_modules/aws-crt/dist/bin/{win*,darwin*,linux-x64*,linux-arm64-musl} && \
			rm -rf node_modules/@node-rs/argon2-linux-arm64-musl/argon2.linux-arm64-musl.node && \
			mkdir -p layer/nodejs && \
			rm -rf layer/nodejs/* && \
			mv node_modules/ layer/nodejs"

	docker run --platform linux/arm64/v8 --rm -v "$(shell pwd)/dist/sqsConsumer":/var/task public.ecr.aws/sam/build-nodejs24.x:latest \
	sh -c "npm i -g yarn && $(yarn_env) yarn $(yarn_install_params) && \
				rm /var/task/package-*.json && \
				rm /var/task/package.json && \
				rm /var/task/yarn.lock && \
				rm -rf node_modules/aws-crt/dist/bin/{win*,darwin*,linux-x64*,linux-arm64-musl} && \
				rm -rf node_modules/@node-rs/argon2-linux-arm64-musl && \
				mkdir -p layer/nodejs && \
				rm -rf layer/nodejs/* && \
				mv node_modules/ layer/nodejs"
	make generate_clients

build_funding_vote:
	rustup target add wasm32-unknown-unknown
	sh src/fundingVote/build-browser.sh
	docker build --platform linux/arm64 --target bundle --output type=local,dest=dist/fundingVote src/fundingVote

generate_clients:
	OPENAPI_SPEC=$(shell pwd)/dist_ui/docs/openapi.json node dist/api/generateClients.js && \
	cd dist/clients/typescript-fetch && npm run build

local:
	mkdir -p dist_devel/
	VITE_BUILD_HASH=$(GIT_HASH) yarn run dev

deploy_prod:
	@echo "Deploying Terraform..."
	terraform -chdir=terraform/envs/prod init -lockfile=readonly
	terraform -chdir=terraform/envs/prod plan -out=tfplan -var="current_active_region=$(current_active_region)"
	terraform -chdir=terraform/envs/prod apply -auto-approve tfplan
	rm terraform/envs/prod/tfplan

deploy_qa:
	chmod 0755 dist/fundingVote/voting-core
	bash terraform/deploy-qa.sh $(current_active_region)

init_terraform:
	terraform -chdir=terraform/envs/qa-voting init
	terraform -chdir=terraform/envs/qa init
	terraform -chdir=terraform/envs/prod init

install:
	yarn

test_live_integration: install
	yarn test:live

test_unit: install
	yarn lint
	terraform -chdir=terraform/envs/qa-voting init -reconfigure -backend=false -lockfile=readonly
	terraform -chdir=terraform/envs/qa-voting fmt -check
	terraform -chdir=terraform/envs/qa-voting validate
	terraform -chdir=terraform/modules/funding_vote fmt -check
	terraform -chdir=terraform/envs/qa init -reconfigure -backend=false -upgrade
	terraform -chdir=terraform/envs/qa fmt -check
	terraform -chdir=terraform/envs/qa validate
	terraform -chdir=terraform/envs/prod init -reconfigure -backend=false -upgrade
	terraform -chdir=terraform/envs/prod fmt -check
	terraform -chdir=terraform/envs/prod validate
	yarn prettier
	yarn test:unit

test_e2e: install
	yarn playwright install
	yarn test:e2e

dev_health_check:
	curl -f https://core.aws.qa.acmuiuc.org/api/v1/healthz && curl -f https://core.aws.qa.acmuiuc.org/

prod_health_check:
	curl -f https://core.acm.illinois.edu/api/v1/healthz && curl -f https://core.acm.illinois.edu

lock_terraform:
	terraform -chdir=terraform/envs/qa-voting providers lock -platform=windows_amd64 -platform=darwin_amd64 -platform=darwin_arm64 -platform=linux_amd64 -platform=linux_arm64
	terraform -chdir=terraform/envs/qa providers lock -platform=windows_amd64 -platform=darwin_amd64 -platform=darwin_arm64 -platform=linux_amd64 -platform=linux_arm64
	terraform -chdir=terraform/envs/prod providers lock -platform=windows_amd64 -platform=darwin_amd64 -platform=darwin_arm64 -platform=linux_amd64 -platform=linux_arm64

upgrade_terraform:
	terraform -chdir=terraform/envs/qa-voting init -reconfigure -backend=false -upgrade
	terraform -chdir=terraform/envs/qa init -reconfigure -backend=false -upgrade
	terraform -chdir=terraform/envs/prod init -reconfigure -backend=false -upgrade
