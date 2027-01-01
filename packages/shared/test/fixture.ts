import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

const DIRECTORY = "test/fixture";

/** test/fixtureの中身を、配布する成果物と同じ形式(tar.gz)にまとめる */
export const packFixture = () =>
  execFileSync("tar", ["--format=ustar", "-czf", "-", "-C", DIRECTORY, ...readdirSync(DIRECTORY)]).toString("base64");
