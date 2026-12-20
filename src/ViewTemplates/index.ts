function getValueFromPath(obj: any, path: string): any {
	const keys = path.trim().split('.')
	let value = obj
	for (const key of keys) {
		if (value === undefined || value === null) return ''
		if (value[key] === undefined || value[key] === null) return ''
		value = value[key]
	}
	return value
}

interface Data {
	[key: string]: any
}

/** Escaped output: `{{path}}`. Raw (trusted) output: `{{{path}}}`. */
function renderValue(value: unknown, raw: boolean): string {
	const text = String(value)
	return raw ? text : Bun.escapeHTML(text)
}

function renderPlaceholders(
	template: string,
	resolve: (path: string) => unknown,
): string {
	return template
		.replace(/\{\{\{\s*([^}]+?)\s*\}\}\}/g, (_match: string, path: string) =>
			renderValue(resolve(path), true),
		)
		.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match: string, path: string) =>
			renderValue(resolve(path), false),
		)
}

export async function ViewTemplates(
	templateFilePath: string,
	data: Data,
): Promise<string> {
	let templateContent = await Bun.file(templateFilePath).text()
	templateContent = templateContent.replace(
		/{{#each\s+([\w.]+)}}([\s\S]*?){{\/each}}/g,
		(_match: string, arrayPath: string, blockContent: string) => {
			const items = getValueFromPath(data, arrayPath)
			if (!Array.isArray(items)) return ''
			return items
				.map(item =>
					blockContent
						.replace(/\{\{\{\s*this\.([^}]+?)\s*\}\}\}/g, (_m: string, path: string) =>
							renderValue(getValueFromPath(item, path), true),
						)
						.replace(/\{\{\s*this\.([^}]+?)\s*\}\}/g, (_m: string, path: string) =>
							renderValue(getValueFromPath(item, path), false),
						),
				)
				.join('')
		},
	)
	return renderPlaceholders(templateContent, path => getValueFromPath(data, path))
}
