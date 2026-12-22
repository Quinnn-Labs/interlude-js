import { main } from "../importer/cli"

void main(process.argv.slice(2)).then((code) => process.exit(code))
