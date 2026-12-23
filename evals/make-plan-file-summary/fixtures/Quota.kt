class Quota {
    private val limit: Int = 10

    fun allows(amount: Int, reserved: Int = 0): Boolean {
        return amount + reserved <= limit
    }
}
