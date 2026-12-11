import * as React from 'react'
import logo from '../../icon.svg'

const source = 'data:image/svg+xml,' + encodeURIComponent(logo)

export function PanelEntry({ size = 18 }: { size?: number }): React.ReactElement {
  return <img src={source} width={size} height={size} alt="" aria-hidden="true" />
}
