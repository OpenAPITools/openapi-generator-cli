import { Inject, Injectable } from '@nestjs/common';

import { type CloseEvent } from 'concurrently';
import * as path from 'path';
import * as fs from 'fs-extra';
import * as glob from 'glob';
import chalk from 'chalk';
import * as os from 'os';
import { VersionManagerService } from './version-manager.service';
import { ConfigService } from './config.service';
import { runConcurrently } from './concurrently.adapter';
import { LOGGER } from '../constants';

interface GeneratorConfig {
  glob: string;
  disabled: boolean;

  [key: string]: unknown;
}

// Engine options taking a repeatable list of flags (arity "..."): an array value is
// written as one flag per item, as the engine does not split a joined one
const REPEATABLE_KEYS = new Set(['inputSpecFiles']);

@Injectable()
export class GeneratorService {
  private readonly configPath = 'generator-cli.generators';
  public readonly enabled = this.configService.has(this.configPath);

  constructor(
    @Inject(LOGGER) private readonly logger: LOGGER,
    private readonly configService: ConfigService,
    private readonly versionManager: VersionManagerService
  ) {}

  public async generate(customGenerator?: string, ...keys: string[]) {
    const cwd = this.configService.cwd;
    const generators = Object.entries(
      this.configService.get<{ [name: string]: GeneratorConfig }>(
        this.configPath,
        {}
      )
    );
    const enabledGenerators = generators
      .filter(([key, { disabled }]) => {
        if (!disabled) return true;
        this.logger.log(
          chalk.grey(
            `[info] Skip ${chalk.yellow(
              key
            )}, because this generator is disabled`
          )
        );
        return false;
      })
      .filter(([key]) => {
        if (!keys.length || keys.includes(key)) return true;
        this.logger.log(
          chalk.grey(
            `[info] Skip ${chalk.yellow(key)}, because only ${keys
              .map((k) => chalk.yellow(k))
              .join(', ')} shall run`
          )
        );
        return false;
      });

    const globsWithNoMatches = [];

    const commands = enabledGenerators
      .map(([name, config]) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { glob: globPattern, disabled, ...params } = config;

        if (!globPattern) {
          return [
            {
              name: `[${name}] ${params.inputSpec}`,
              command: this.buildCommand(cwd, params, customGenerator),
            },
          ];
        }

        const specFiles = glob.sync(globPattern, { cwd });

        if (specFiles.length < 1) {
          globsWithNoMatches.push(globPattern);
        }

        return glob.sync(globPattern, { cwd }).map((spec) => ({
          name: `[${name}] ${spec}`,
          command: this.buildCommand(cwd, params, customGenerator, spec),
        }));
      })
      .flat();

    const generated =
      commands.length > 0 &&
      (await (async () => {
        try {
          this.printResult(
            await runConcurrently(commands, { maxProcesses: 10 }).result,
          );
          return true;
        } catch (e) {
          this.printResult(e);
          return false;
        }
      })());

    globsWithNoMatches.map((g) =>
      this.logger.log(
        chalk.yellow(`[warn] Did not found any file matching glob "${g}"`)
      )
    );
    return generated;
  }

  private printResult(res?: CloseEvent[]) {
    if (res) {
      this.logger.log(
        res
          .sort((a, b) => a.command.name.localeCompare(b.command.name))
          .map(({ exitCode, command }) => {
            const failed = typeof exitCode === 'string' || exitCode > 0;
            return [
              chalk[failed ? 'red' : 'green'](command.name),
              ...(failed ? [chalk.yellow(`  ${command.command}\n`)] : []),
            ].join('\n');
          })
          .join('\n'),
      );
    }
  }

  private buildCommand(
    cwd: string,
    params: Record<string, unknown>,
    customGenerator?: string,
    specFile?: string
  ) {
    const dockerVolumes = {};
    const absoluteSpecPath = specFile
      ? path.resolve(cwd, specFile)
      : String(params.inputSpec);

    const ext = path.extname(absoluteSpecPath);
    const name = path.basename(absoluteSpecPath, ext);

    const placeholders: { [key: string]: string } = {
      name,
      Name: name.charAt(0).toUpperCase() + name.slice(1),

      cwd,

      base: path.basename(absoluteSpecPath),
      dir: specFile && path.dirname(absoluteSpecPath),
      path: absoluteSpecPath,

      relDir: specFile && path.dirname(specFile),
      relPath: specFile,
      ext: ext.split('.').slice(-1).pop(),
    };

    const command = Object.entries({
      inputSpec: absoluteSpecPath,
      ...params,
    })
      .map(([k, v]) => {
        const key = k
          .replace(/([a-z])([A-Z])/g, '$1-$2')
          .replace(/[\s_]+/g, '-')
          .toLowerCase();

        if (Array.isArray(v) && REPEATABLE_KEYS.has(k)) {
          return v
            .map((item, index) =>
              this.serializeValue(
                cwd,
                key,
                `${key}-${index}`,
                item,
                placeholders,
                dockerVolumes,
              ),
            )
            .filter((serialized) => serialized !== undefined)
            .map((serialized) => `--${key}=${serialized}`)
            .join(' ');
        }

        const value = (() => {
          // arrays are passed as comma separated lists, matching the csv
          // semantics of CLI flags like --openapi-generator-ignore-list
          if (Array.isArray(v)) {
            return `"${v.join(',')}"`;
          }

          return this.serializeValue(
            cwd,
            key,
            key,
            v,
            placeholders,
            dockerVolumes,
          );
        })();

        return value === undefined ? `--${key}` : `--${key}=${value}`;
      })
      .filter(Boolean)
      .join(' ');

    return this.cmd(
      customGenerator,
      this.replacePlaceholders(placeholders, command),
      dockerVolumes
    );
  }

  private serializeValue(
    cwd: string,
    key: string,
    dockerKey: string,
    v: unknown,
    placeholders: { [key: string]: string },
    dockerVolumes: { [containerPath: string]: string }
  ): string | undefined {
    switch (typeof v) {
      case 'object':
        return `"${Object.entries(v as Record<string, unknown>)
          .map((z) => z.join('='))
          .join(',')}"`;
      case 'number':
      case 'bigint':
        return `${v}`;
      case 'boolean':
        return undefined;
      default: {
        let text = v as string;
        if (this.configService.useDocker) {
          text = this.replacePlaceholders(placeholders, text);

          if (key === 'output') {
            fs.ensureDirSync(text);
          }

          if (fs.existsSync(text)) {
            dockerVolumes[`/local/${dockerKey}`] = path.resolve(cwd, text);
            return `"/local/${dockerKey}"`;
          }
        }

        return `"${text}"`;
      }
    }
  }

  private replacePlaceholders(
    placeholders: Record<string, string>,
    input: string
  ) {
    return Object.entries(placeholders)
      .filter(([, replacement]) => !!replacement)
      .reduce((acc, [search, replacement]) => {
        return acc.split(`#{${search}}`).join(replacement);
      }, input);
  }

  private cmd = (
    customGenerator: string | undefined,
    appendix: string,
    dockerVolumes = {}
  ) => {
    if (this.configService.useDocker) {
      const volumes = Object.entries(dockerVolumes)
        .map(([k, v]) => `-v "${v}:${k}"`)
        .join(' ');
      const userInfo = os.userInfo();
      const userArg =
        userInfo.uid !== -1 ? `--user ${userInfo.uid}:${userInfo.gid}` : ``;

      return [
        `docker run --rm`,
        userArg,
        volumes,
        this.versionManager.getDockerImageName(),
        'generate',
        appendix,
      ].join(' ');
    }

    const cliPath = this.versionManager.filePath();
    let subCmd: string;
    if (customGenerator) {
      subCmd = fs.existsSync(cliPath)
        ? `-cp "${[cliPath, customGenerator].join(
            this.isWin() ? ';' : ':'
          )}" org.openapitools.codegen.OpenAPIGenerator`
        : `-jar "${customGenerator}"`;
    } else {
      subCmd = `-jar "${cliPath}"`;
    }
    return ['java', process.env['JAVA_OPTS'], subCmd, 'generate', appendix]
      .filter((str): str is string => str != null && typeof str === 'string')
      .join(' ');
  };

  private isWin = () => process.platform === 'win32';
}
