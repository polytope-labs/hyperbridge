import { useId } from "react"

const HYPER_PATH =
	"M0 136.601V2.297h22.17v57.139h71.823V2.296h22.17v134.305h-22.17v-57.23H22.17v57.23zm121.751-97.1h23.452l28.308 72.297h1.741l28.49-72.297h23.27l-55.517 132.835h-23.269l14.475-34.816zm110.94 132.835V39.501h19.514l1.923 13.412h1.833q12-15.984 33.254-15.984a47 47 0 0 1 16.948 3.124q8.154 3.03 14.383 9.37 6.321 6.246 10.077 15.984 3.757 9.645 3.757 22.69 0 12.953-3.757 22.599-3.756 9.553-10.077 15.984-6.23 6.338-14.383 9.462a47 47 0 0 1-16.948 3.123q-21.345 0-33.254-15.984h-1.833v49.055zm21.437-84.239q0 16.168 8.245 24.436t21.163 8.268q12.916 0 21.162-7.993 8.336-7.992 8.336-24.71 0-16.72-8.245-24.712-8.245-8.085-21.253-8.084-12.918 0-21.163 8.268-8.244 8.267-8.245 24.527m91.52 0q0-12.953 3.756-22.598t10.443-15.985q6.688-6.43 15.666-9.461 8.977-3.124 19.696-3.124 11.818 0 21.254 3.95 9.527 3.95 15.848 11.391 6.413 7.35 9.345 18.006 2.015 7.257 2.015 15.8 0 4.042-.458 8.36h-75.762q1.466 13.503 8.978 20.118t18.78 6.614q6.78 0 12.551-2.756 5.864-2.847 8.886-7.808h22.994q-4.122 13.32-15.94 21.036-11.817 7.625-28.491 7.625-10.719 0-19.788-3.215-9.07-3.216-15.757-9.462-6.687-6.339-10.352-15.892-3.664-9.646-3.664-22.599M368.001 77.9h53.317q-2.29-12.402-9.711-17.638-7.42-5.328-16.398-5.328-10.169 0-17.498 5.604-7.236 5.512-9.71 17.362m90.786 58.701v-97.1H478.3l1.924 15.066h1.832q5.221-7.716 13.284-11.391 8.152-3.675 22.353-3.675v19.935q-4.49-.46-8.337-.46-13.009 0-19.879 5.42-8.887 7.073-9.253 22.874v49.331z"
const F_PATH = "M527 2.297h100v20h-78v37.139h68v20h-68v57.165h-22z"
const X_PATH = "m645 20 105 100m0-100L645 120"

/**
 * The HyperFX wordmark as the website draws it: "Hyper" in the current text colour and
 * "FX" in the Hyperbridge brand gradient (cyan, magenta, yellow).
 */
export function HyperfxLogo({ className }: { className?: string }) {
	const gradientId = useId()

	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			viewBox="0 0 762 175"
			fill="none"
			role="img"
			aria-label="HyperFX"
			className={className}
		>
			<defs>
				<linearGradient id={gradientId} x1="527" y1="0" x2="762" y2="140" gradientUnits="userSpaceOnUse">
					<stop offset="0" stopColor="#4ADEFF" />
					<stop offset="0.55" stopColor="#FF35EB" />
					<stop offset="1" stopColor="#FFED4A" />
				</linearGradient>
			</defs>
			<path d={HYPER_PATH} fill="currentColor" />
			<path d={F_PATH} fill={`url(#${gradientId})`} />
			<path d={X_PATH} stroke={`url(#${gradientId})`} strokeWidth="22" strokeLinecap="square" />
		</svg>
	)
}
